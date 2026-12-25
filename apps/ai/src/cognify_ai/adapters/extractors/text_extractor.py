from cognify_ai.adapters.extractors.decoding import decode_text
from cognify_ai.domain.cleaning import clean_text
from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.domain.models import ExtractedDocument, IngestionLimits, TextBlock


def extract_text(content: bytes, limits: IngestionLimits) -> ExtractedDocument:
    text = clean_text(decode_text(content))
    if len(text) > limits.max_text_chars:
        raise PermanentIngestionError(
            "TEXT_TOO_LONG", "This file contains too much text to process."
        )
    if not text:
        raise PermanentIngestionError("NO_EXTRACTABLE_TEXT", "This file contains no text.")
    return ExtractedDocument(blocks=[TextBlock(text)])
