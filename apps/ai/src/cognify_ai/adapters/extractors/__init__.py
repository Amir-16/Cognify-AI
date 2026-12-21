"""Extractors turn file bytes into text blocks. One module per format."""

from cognify_ai.adapters.extractors.csv_extractor import extract_csv
from cognify_ai.adapters.extractors.docx_extractor import extract_docx
from cognify_ai.adapters.extractors.pdf_extractor import extract_pdf
from cognify_ai.adapters.extractors.text_extractor import extract_text
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.file_types import CSV, DOCX, PDF, TXT
from cognify_ai.domain.models import ExtractedDocument, IngestionLimits

_BY_TYPE = {PDF: extract_pdf, DOCX: extract_docx, TXT: extract_text, CSV: extract_csv}


def extract(content: bytes, mime_type: str, limits: IngestionLimits) -> ExtractedDocument:
    """Dispatch on MIME type. Implements the `Extractor` port."""
    extractor = _BY_TYPE.get(mime_type)
    if extractor is None:
        raise PermanentIngestionError("UNSUPPORTED_TYPE", "This file type is not supported.")
    return extractor(content, limits)
