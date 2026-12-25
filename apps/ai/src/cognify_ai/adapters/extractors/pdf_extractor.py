"""PDF text via pypdf (BSD). PyMuPDF is avoided on purpose: AGPL in a SaaS (guidelines §8.1).

Scanned PDFs have no text layer; OCR is out of scope, so they fail with a clear reason.
"""

import io
import logging

from pypdf import PdfReader
from pypdf.errors import PdfReadError

from cognify_ai.domain.cleaning import clean_text, strip_repeated_page_furniture
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.models import ExtractedDocument, IngestionLimits, TextBlock

# pypdf logs recoverable parser complaints at WARNING; they can quote file content.
logging.getLogger("pypdf").setLevel(logging.ERROR)

_CORRUPT = ("CORRUPT_FILE", "The PDF appears to be damaged and could not be read.")


def extract_pdf(content: bytes, limits: IngestionLimits) -> ExtractedDocument:
    try:
        reader = PdfReader(io.BytesIO(content), strict=False)
        # Many PDFs are "encrypted" with an empty user password; try that, nothing else.
        if reader.is_encrypted and not reader.decrypt(""):
            raise PermanentIngestionError(
                "ENCRYPTED_FILE", "This PDF is password-protected and cannot be read."
            )
        page_count = len(reader.pages)
        if page_count > limits.max_pdf_pages:
            raise PermanentIngestionError(
                "TOO_MANY_PAGES", f"This PDF has more than {limits.max_pdf_pages} pages."
            )
        texts: list[str] = []
        total_chars = 0
        failed_pages = 0
        for page in reader.pages:
            try:
                page_text = clean_text(page.extract_text() or "")
            except Exception:
                failed_pages += 1
                page_text = ""
            total_chars += len(page_text)
            if total_chars > limits.max_text_chars:
                raise PermanentIngestionError(
                    "TEXT_TOO_LONG", "This file contains too much text to process."
                )
            texts.append(page_text)
    except PermanentIngestionError:
        raise
    except (PdfReadError, ValueError, KeyError, TypeError, OSError, RecursionError) as exc:
        raise PermanentIngestionError(*_CORRUPT) from exc

    if page_count > 0 and failed_pages == page_count:
        raise PermanentIngestionError(*_CORRUPT)

    texts = strip_repeated_page_furniture(texts)
    blocks = [TextBlock(text, page_number=i) for i, text in enumerate(texts, start=1) if text]
    if not blocks:
        raise PermanentIngestionError(
            "NO_EXTRACTABLE_TEXT",
            "No text could be extracted. Scanned or image-only PDFs are not supported yet.",
        )
    return ExtractedDocument(blocks=blocks, page_count=page_count)
