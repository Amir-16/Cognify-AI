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


class LlmUnavailableError(Exception):
    """The LLM could not answer (timeout, rate limit, provider outage, blocked output)."""
