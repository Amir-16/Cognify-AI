"""Text cleaning (guidelines §8.1): NFKC, de-hyphenation, whitespace, repeated headers/footers."""

import re
import unicodedata
from collections import Counter

# Control characters except tab and newline; zero-width and bidi characters.
_CONTROL = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]"
)
_HYPHEN_BREAK = re.compile(r"(?<=[a-z])-\n(?=[a-z])")
_SPACES = re.compile(r"[ \t\u00a0]+")
_BLANK_LINES = re.compile(r"\n{3,}")
_DIGITS = re.compile(r"\d+")


def clean_text(text: str) -> str:
    """Normalise one block of extracted text. Deterministic and idempotent."""
    text = unicodedata.normalize("NFKC", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _CONTROL.sub("", text)
    text = _HYPHEN_BREAK.sub("", text)  # "exam-\nple" -> "example"
    text = _SPACES.sub(" ", text)
    text = "\n".join(line.strip() for line in text.split("\n"))
    text = _BLANK_LINES.sub("\n\n", text)
    return text.strip()


def _furniture_key(line: str) -> str:
    """Page numbers differ per page, so "Page 3 of 10" and "Page 4 of 10" must compare equal."""
    return _DIGITS.sub("#", line.strip().lower())


def strip_repeated_page_furniture(pages: list[str], *, edge_lines: int = 2) -> list[str]:
    """Remove running headers and footers.

    A line is furniture if, among the first or last `edge_lines` lines of a page,
    it appears (ignoring digits) on at least half of the pages and on at least
    three pages. Needs several pages to be sure, so short documents are untouched.
    """
    if len(pages) < 3:
        return pages
    counts: Counter[str] = Counter()
    for page in pages:
        lines = [ln for ln in page.split("\n") if ln.strip()]
        edges = {_furniture_key(ln) for ln in lines[:edge_lines] + lines[-edge_lines:]}
        counts.update(key for key in edges if key)
    threshold = max(3, (len(pages) + 1) // 2)
    furniture = {key for key, n in counts.items() if n >= threshold}
    if not furniture:
        return pages

    cleaned: list[str] = []
    for page in pages:
        lines = page.split("\n")
        non_blank = [i for i, ln in enumerate(lines) if ln.strip()]
        edge_indexes = set(non_blank[:edge_lines] + non_blank[-edge_lines:])
        kept = [
            ln
            for i, ln in enumerate(lines)
            if not (i in edge_indexes and _furniture_key(ln) in furniture)
        ]
        cleaned.append("\n".join(kept).strip())
    return cleaned
