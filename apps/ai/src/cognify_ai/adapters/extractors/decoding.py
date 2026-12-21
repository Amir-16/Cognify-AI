"""Decode text files whose encoding we don't know."""

from charset_normalizer import from_bytes

from cognify_ai.domain.errors import PermanentIngestionError


def decode_text(content: bytes) -> str:
    # BOMs are handled first because detection on tiny files is unreliable.
    if content.startswith(b"\xef\xbb\xbf"):
        return content[3:].decode("utf-8", errors="replace")
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        pass
    match = from_bytes(content).best()
    if match is None:
        raise PermanentIngestionError(
            "UNDECODABLE_TEXT", "The text encoding of this file could not be determined."
        )
    return str(match)
