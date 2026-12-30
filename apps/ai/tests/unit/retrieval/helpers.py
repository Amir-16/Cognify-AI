import uuid
from collections.abc import Sequence
from uuid import UUID

from cognify_ai.domain.retrieval import RetrievedChunk


def chunk(content: str, *, filename: str = "doc.pdf", page: int | None = 1) -> RetrievedChunk:
    return RetrievedChunk(
        chunk_id=uuid.uuid4(),
        document_id=uuid.uuid4(),
        filename=filename,
        chunk_index=0,
        page_number=page,
        section_title=None,
        content=content,
    )


class FakeSearch:
    def __init__(self, vector: list[RetrievedChunk], keyword: list[RetrievedChunk]) -> None:
        self.vector, self.keyword = vector, keyword
        self.tenants: list[UUID] = []

    async def vector_search(
        self,
        tenant_id: UUID,
        query_embedding: Sequence[float],
        *,
        limit: int,
        document_ids: Sequence[UUID] | None,
    ) -> list[RetrievedChunk]:
        self.tenants.append(tenant_id)
        return self.vector[:limit]

    async def keyword_search(
        self, tenant_id: UUID, query: str, *, limit: int, document_ids: Sequence[UUID] | None
    ) -> list[RetrievedChunk]:
        self.tenants.append(tenant_id)
        return self.keyword[:limit]


class FakeEmbedder:
    model_id = "fake"

    def embed_query(self, text: str) -> list[float]:
        return [0.0] * 384

    def count_tokens(self, text: str) -> int:
        return len(text.split())


class FixedReranker:
    """Gives each chunk the score listed for its content (default: very irrelevant)."""

    model_id = "fixed-reranker"

    def __init__(self, scores: dict[str, float]) -> None:
        self.scores = scores

    def score(self, query: str, chunks: Sequence[RetrievedChunk]) -> list[float]:
        return [self.scores.get(c.content, -10.0) for c in chunks]
