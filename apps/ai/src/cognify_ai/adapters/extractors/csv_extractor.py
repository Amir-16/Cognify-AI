"""CSV: groups of rows, each group starting with the header row (guidelines §8.1).

Repeating the header keeps every chunk self-describing: a row chunk read in
isolation still says which column is which.
"""

import csv
import io

from cognify_ai.adapters.extractors.decoding import decode_text
from cognify_ai.domain.cleaning import clean_text
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.models import ExtractedDocument, IngestionLimits, TextBlock

# About 400 tokens of English text; the chunker splits further if a group is still too big.
_GROUP_CHAR_BUDGET = 1600
_MAX_FIELD_BYTES = 1_000_000


def _join(row: list[str]) -> str:
    return " | ".join(cell.strip() for cell in row)


def extract_csv(content: bytes, limits: IngestionLimits) -> ExtractedDocument:
    text = decode_text(content)
    if len(text) > limits.max_text_chars:
        raise PermanentIngestionError(
            "TEXT_TOO_LONG", "This file contains too much text to process."
        )
    try:
        dialect: type[csv.Dialect] | csv.Dialect = csv.Sniffer().sniff(
            text[:4096], delimiters=",;\t|"
        )
    except csv.Error:
        dialect = csv.excel
    csv.field_size_limit(_MAX_FIELD_BYTES)

    blocks: list[TextBlock] = []
    header: str | None = None
    group: list[str] = []
    group_chars = 0
    rows = 0
    try:
        for row in csv.reader(io.StringIO(text, newline=""), dialect):
            if not any(cell.strip() for cell in row):
                continue
            rows += 1
            if rows > limits.max_csv_rows:
                raise PermanentIngestionError(
                    "TOO_MANY_ROWS", f"This file has more than {limits.max_csv_rows:,} rows."
                )
            line = _join(row)
            if header is None:
                header = line
                continue
            if group and group_chars + len(line) > _GROUP_CHAR_BUDGET:
                blocks.append(TextBlock(clean_text("\n".join([header, *group]))))
                group, group_chars = [], 0
            group.append(line)
            group_chars += len(line) + 1
    except csv.Error as exc:
        raise PermanentIngestionError("CORRUPT_FILE", "The CSV file could not be parsed.") from exc
    if group:
        blocks.append(TextBlock(clean_text("\n".join([header or "", *group]))))
    if not blocks and header:  # header only
        blocks.append(TextBlock(clean_text(header)))
    if not blocks:
        raise PermanentIngestionError("NO_EXTRACTABLE_TEXT", "This file contains no data.")
    return ExtractedDocument(blocks=blocks)
