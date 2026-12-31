"""Ports for retrieval and generation. Adapters implement them (guidelines §8.4)."""

from collections.abc import AsyncIterator, Sequence
from typing import Protocol
from uuid import UUID

from cognify_ai.domain.generation import GenerationChunk, GenerationRequest, GenerationResult
from cognify_ai.domain.retrieval import RetrievedChunk


class QueryEmbedder(Protocol):
    model_id: str

    def embed_query(self, text: str) -> list[float]:
        """Normalised query embedding. CPU-bound: call from a worker thread."""
        ...

    def count_tokens(self, text: str) -> int:
        """Tokens the model sees for `text` (for usage metering). CPU-bound."""
        ...


class ChunkSearch(Protocol):
    """Both searches run inside ONE tenant's RLS context and return best-first lists.

    Only chunks of READY, non-deleted documents at their current version are searchable.
    `document_ids` narrows the search; ids from another tenant simply match nothing.
    """

    async def vector_search(
        self,
        tenant_id: UUID,
        query_embedding: Sequence[float],
        *,
        limit: int,
        document_ids: Sequence[UUID] | None,
    ) -> list[RetrievedChunk]: ...

    async def keyword_search(
        self,
        tenant_id: UUID,
        query: str,
        *,
        limit: int,
        document_ids: Sequence[UUID] | None,
    ) -> list[RetrievedChunk]: ...


class Reranker(Protocol):
    model_id: str

    def score(self, query: str, chunks: Sequence[RetrievedChunk]) -> list[float]:
        """One relevance score per chunk, same order. Higher is better. CPU-bound."""
        ...


class LLMProvider(Protocol):
    model: str

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        """Raises LlmUnavailableError on timeout, rate limit, outage or blocked output."""
        ...

    def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]:
        """Yield text pieces as they are produced; the final chunk carries token usage.

        Raises LlmUnavailableError, possibly after some text was already yielded.
        """
        ...


class LlmRateLimiter(Protocol):
    """A limit shared by every ai-api replica, because the provider's limit is per API key."""

    async def try_acquire(self) -> float | None:
        """Take one request slot. 0.0 = granted. A positive number = seconds to wait before
        trying again. None = the daily budget is used up."""
        ...

    async def cool_down(self, seconds: float) -> None:
        """The provider said 429: refuse everybody for a while, instead of everyone retrying."""
        ...

    def seconds_until_daily_reset(self) -> float: ...
