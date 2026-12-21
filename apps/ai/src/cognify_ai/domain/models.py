"""Plain data the ingestion pipeline passes around. No framework or vendor imports."""

from dataclasses import dataclass, field


@dataclass(frozen=True, slots=True)
class TextBlock:
    """A run of text from one place in the document."""

    text: str
    page_number: int | None = None
    section_title: str | None = None


@dataclass(frozen=True, slots=True)
class ExtractedDocument:
    blocks: list[TextBlock]
    page_count: int | None = None


@dataclass(frozen=True, slots=True)
class Chunk:
    index: int
    content: str
    token_count: int
    page_number: int | None = None
    section_title: str | None = None
    metadata: dict[str, int | str] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class IngestionLimits:
    max_pdf_pages: int
    max_text_chars: int
    max_csv_rows: int
    max_decompressed_bytes: int = 100 * 1024 * 1024
    max_zip_entries: int = 2000
    max_compression_ratio: int = 200
