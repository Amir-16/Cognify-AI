"""DOCX via python-docx, with zip-bomb protection (guidelines §7.4).

A DOCX is a zip file, and a tiny zip can expand to gigabytes. We check the
archive's declared sizes BEFORE handing it to any parser.
"""

import io
import zipfile

from docx import Document
from docx.document import Document as DocxDocument
from docx.table import Table
from docx.text.paragraph import Paragraph

from cognify_ai.domain.cleaning import clean_text
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.models import ExtractedDocument, IngestionLimits, TextBlock


def _check_archive(content: bytes, limits: IngestionLimits) -> None:
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            infos = archive.infolist()
            if len(infos) > limits.max_zip_entries:
                raise PermanentIngestionError("UNSAFE_FILE", "This file has an unusual structure.")
            total = sum(info.file_size for info in infos)
            if total > limits.max_decompressed_bytes:
                raise PermanentIngestionError("UNSAFE_FILE", "This file expands to an unsafe size.")
            compressed = max(1, sum(info.compress_size for info in infos))
            if total / compressed > limits.max_compression_ratio:
                raise PermanentIngestionError(
                    "UNSAFE_FILE", "This file has an unsafe compression ratio."
                )
    except zipfile.BadZipFile as exc:
        raise PermanentIngestionError("CORRUPT_FILE", "The file appears to be damaged.") from exc


def _heading_text(paragraph: Paragraph) -> str | None:
    style = paragraph.style.name if paragraph.style is not None and paragraph.style.name else ""
    if style == "Title" or style.startswith("Heading"):
        title = clean_text(paragraph.text)
        return title or None
    return None


def _table_text(table: Table) -> str:
    lines = []
    for row in table.rows:
        cells = []
        seen: set[int] = set()
        for cell in row.cells:
            if id(cell._tc) in seen:
                continue
            seen.add(id(cell._tc))
            cells.append(clean_text(cell.text).replace("\n", " "))
        if any(cells):
            lines.append(" | ".join(cells))
    return "\n".join(lines)


def extract_docx(content: bytes, limits: IngestionLimits) -> ExtractedDocument:
    _check_archive(content, limits)
    try:
        document: DocxDocument = Document(io.BytesIO(content))
        blocks: list[TextBlock] = []
        section: str | None = None
        total_chars = 0
        for item in document.iter_inner_content():
            if isinstance(item, Paragraph):
                heading = _heading_text(item)
                if heading:
                    section = heading
                text = clean_text(item.text)
            else:
                text = _table_text(item)
            if not text:
                continue
            total_chars += len(text)
            if total_chars > limits.max_text_chars:
                raise PermanentIngestionError(
                    "TEXT_TOO_LONG", "This file contains too much text to process."
                )
            blocks.append(TextBlock(text, section_title=section))
    except PermanentIngestionError:
        raise
    except Exception as exc:
        raise PermanentIngestionError(
            "CORRUPT_FILE", "The document appears to be damaged and could not be read."
        ) from exc
    if not blocks:
        raise PermanentIngestionError("NO_EXTRACTABLE_TEXT", "This document contains no text.")
    return ExtractedDocument(blocks=blocks)
