"""Check the real bytes, not the label (guidelines §7.4).

The API only checks names and MIME types.
"""

import io
import zipfile

from cognify_ai.domain.errors import PermanentIngestionError

PDF = "application/pdf"
DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
TXT = "text/plain"
CSV = "text/csv"
SUPPORTED_TYPES = frozenset({PDF, DOCX, TXT, CSV})


def _mismatch() -> PermanentIngestionError:
    return PermanentIngestionError(
        "FILE_TYPE_MISMATCH", "The file's contents do not match its type."
    )


# Bytes that appear in text files: tab, newline, form feed, carriage return, and 0x20+.
_TEXTUAL_CONTROLS = frozenset({0x09, 0x0A, 0x0C, 0x0D})


def _looks_binary(sample: bytes) -> bool:
    """Text and CSV have no NUL bytes and almost no control characters."""
    if not sample:
        return False
    if b"\x00" in sample:
        return True
    controls = sum(1 for b in sample if b < 0x20 and b not in _TEXTUAL_CONTROLS)
    return controls / len(sample) > 0.01


def verify_signature(content: bytes, mime_type: str) -> None:
    """Raises PermanentIngestionError unless the bytes look like `mime_type`."""
    if mime_type not in SUPPORTED_TYPES:
        raise PermanentIngestionError("UNSUPPORTED_TYPE", "This file type is not supported.")
    if mime_type == PDF:
        # The spec allows up to 1 KiB of junk before the header; real readers accept it too.
        if b"%PDF-" not in content[:1024]:
            raise _mismatch()
    elif mime_type == DOCX:
        if not content.startswith(b"PK\x03\x04"):
            raise _mismatch()
        try:
            with zipfile.ZipFile(io.BytesIO(content)) as archive:
                if "word/document.xml" not in archive.namelist():
                    raise _mismatch()
        except zipfile.BadZipFile as exc:
            raise PermanentIngestionError(
                "CORRUPT_FILE", "The file appears to be damaged."
            ) from exc
    elif _looks_binary(content[:8192]):
        raise _mismatch()
