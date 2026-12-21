"""Citation validation (guidelines §7.5): the model may only cite sources it was given."""

import re
from dataclasses import dataclass

# [1], [12], [1, 2]. Numbers above 99 are left alone so "[2024]" in prose is not mangled.
_MARKER = re.compile(r"\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]")


@dataclass(frozen=True, slots=True)
class CitationCheck:
    text: str
    cited: list[int]  # valid source numbers, in order of first use
    removed: int  # markers (or parts of markers) that pointed at no real source


def validate_citations(answer: str, source_count: int) -> CitationCheck:
    """Drop `[n]` markers that don't match a source number 1..source_count."""
    cited: list[int] = []
    removed = 0

    def fix(match: re.Match[str]) -> str:
        nonlocal removed
        numbers = [int(part) for part in match.group(1).split(",")]
        valid = [n for n in numbers if 1 <= n <= source_count]
        removed += len(numbers) - len(valid)
        for n in valid:
            if n not in cited:
                cited.append(n)
        return f"[{', '.join(str(n) for n in valid)}]" if valid else ""

    text = _MARKER.sub(fix, answer)
    text = re.sub(r"[ \t]{2,}", " ", text)  # a removed marker can leave a double space
    text = re.sub(r"\s+([.,;:!?])", r"\1", text)
    return CitationCheck(text=text.strip(), cited=cited, removed=removed)
