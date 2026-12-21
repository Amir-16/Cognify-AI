"""Failure classification: the retry policy depends on it (guidelines §9)."""


class IngestionError(Exception):
    """Base class. `code` is stable and machine-readable; `user_message` is safe to show users.

    Never put file contents or raw parser errors in either: they are stored,
    sent over Kafka and displayed.
    """

    def __init__(self, code: str, user_message: str) -> None:
        super().__init__(code)
        self.code = code
        self.user_message = user_message


class PermanentIngestionError(IngestionError):
    """Retrying cannot help (corrupt file, unsupported type, limits exceeded)."""


class TransientIngestionError(IngestionError):
    """Retrying might help (storage or database blip, timeout)."""

    def __init__(self, code: str = "TEMPORARY_FAILURE") -> None:
        super().__init__(
            code,
            "We couldn't process this file right now. Please try again in a few minutes.",
        )
