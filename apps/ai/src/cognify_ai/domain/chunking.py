"""Structure-aware recursive chunking (guidelines §8.1).

Splits by structure first (section -> paragraph -> sentence -> words) and
packs the pieces into chunks of about `target_tokens`, repeating the last
~15% as overlap so a fact on a boundary is still found whole. Token counts
come from the embedder's own tokenizer, so "400 tokens" means what the model sees.
"""

import re
from collections.abc import Callable
from dataclasses import dataclass

from cognify_ai.domain.models import Chunk, TextBlock

TokenCounter = Callable[[str], int]

_PARAGRAPH_SPLIT = re.compile(r"\n\s*\n")
_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(\[])")


@dataclass(frozen=True, slots=True)
class _Unit:
    text: str
    tokens: int
    page: int | None
    section: str | None


def _split_oversized(text: str, target: int, count: TokenCounter) -> list[str]:
    """Break text that is too big for one chunk: lines, then sentences, then words."""
    if count(text) <= target:
        return [text]
    for splitter in (lambda t: t.split("\n"), lambda t: _SENTENCE_SPLIT.split(t)):
        parts = [p for p in (s.strip() for s in splitter(text)) if p]
        if len(parts) > 1:
            return [piece for part in parts for piece in _split_oversized(part, target, count)]
    # One enormous "sentence" (no punctuation, e.g. a minified table cell): cut by words.
    pieces: list[str] = []
    current: list[str] = []
    for word in text.split():
        if count(word) > target:  # a single "word" longer than the budget
            if current:
                pieces.append(" ".join(current))
                current = []
            pieces.extend(_hard_cut(word, target, count))
            continue
        current.append(word)
        if count(" ".join(current)) > target:
            current.pop()
            pieces.append(" ".join(current))
            current = [word]
    if current:
        pieces.append(" ".join(current))
    return pieces


def _hard_cut(word: str, target: int, count: TokenCounter) -> list[str]:
    """Halve a too-long string until every piece fits (minified blobs, base64, ...)."""
    if count(word) <= target or len(word) <= 1:
        return [word]
    middle = len(word) // 2
    return _hard_cut(word[:middle], target, count) + _hard_cut(word[middle:], target, count)


def _units(blocks: list[TextBlock], target: int, count: TokenCounter) -> list[_Unit]:
    units: list[_Unit] = []
    for block in blocks:
        for paragraph in _PARAGRAPH_SPLIT.split(block.text):
            paragraph = paragraph.strip()
            if not paragraph:
                continue
            for piece in _split_oversized(paragraph, target, count):
                units.append(_Unit(piece, count(piece), block.page_number, block.section_title))
    return units


def chunk_blocks(
    blocks: list[TextBlock],
    count_tokens: TokenCounter,
    *,
    target_tokens: int = 400,
    overlap_ratio: float = 0.15,
) -> list[Chunk]:
    """Pack extracted blocks into overlapping chunks. Pure and deterministic."""
    if target_tokens < 1:
        raise ValueError("target_tokens must be positive")
    overlap_budget = int(target_tokens * overlap_ratio)
    units = _units(blocks, target_tokens, count_tokens)

    chunks: list[Chunk] = []
    current: list[_Unit] = []
    current_tokens = 0

    def flush() -> None:
        nonlocal current, current_tokens
        if not current:
            return
        first, last = current[0], current[-1]
        content = "\n\n".join(u.text for u in current)
        metadata: dict[str, int | str] = {}
        if first.page is not None and last.page is not None and last.page != first.page:
            metadata["page_end"] = last.page
        chunks.append(
            Chunk(
                index=len(chunks),
                content=content,
                # Re-count the joined text: the separators count too.
                token_count=count_tokens(content),
                page_number=first.page,
                section_title=first.section,
                metadata=metadata,
            )
        )

    for unit in units:
        new_section = bool(current) and unit.section != current[-1].section
        if current and (new_section or current_tokens + unit.tokens > target_tokens):
            flush()
            tail: list[_Unit] = []
            carried = 0
            if not new_section:  # never carry text across a section boundary
                for previous in reversed(current):
                    if carried + previous.tokens > overlap_budget:
                        break
                    tail.insert(0, previous)
                    carried += previous.tokens
            current = tail
            current_tokens = carried
        current.append(unit)
        current_tokens += unit.tokens
    flush()
    return chunks
