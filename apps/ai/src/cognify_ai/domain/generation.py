"""Provider-neutral generation types. Adapters translate these to a vendor SDK (guidelines §8.4)."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class GenerationRequest:
    system: str
    user: str
    max_output_tokens: int
    temperature: float = 0.0  # grounded Q&A should be repeatable, not creative


@dataclass(frozen=True, slots=True)
class GenerationResult:
    text: str
    input_tokens: int | None
    output_tokens: int | None
    model: str


@dataclass(frozen=True, slots=True)
class GenerationChunk:
    """One piece of a streamed answer. The last chunk carries the usage counts."""

    text: str = ""
    input_tokens: int | None = None
    output_tokens: int | None = None


class LlmUnavailableError(Exception):
    """The LLM could not answer (timeout, rate limit, provider outage, blocked output)."""


class LlmRateLimitedError(LlmUnavailableError):
    """The provider's rate or daily limit is reached (or our own limiter says so).

    `retry_after_s` is the provider's hint when it gave one, or our own estimate.
    """

    def __init__(self, reason: str, *, retry_after_s: float | None = None) -> None:
        super().__init__(reason)
        self.retry_after_s = retry_after_s
