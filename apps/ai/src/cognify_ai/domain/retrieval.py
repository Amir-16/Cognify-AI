"""Retrieval types and Reciprocal Rank Fusion (guidelines §8.2). Pure functions, no I/O."""

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID


@dataclass(frozen=True, slots=True)
class RetrievedChunk:
    chunk_id: UUID
    document_id: UUID
    filename: str
    chunk_index: int
    page_number: int | None
    section_title: str | None
    content: str


@dataclass(frozen=True, slots=True)
class ScoredChunk:
    chunk: RetrievedChunk
    score: float


def rrf_fuse(
    rankings: Sequence[Sequence[RetrievedChunk]], *, k: int = 60, limit: int
) -> list[ScoredChunk]:
    """Merge several best-first rankings into one.

    Each list gives a chunk 1 / (k + rank) points (rank starts at 1) and the points add up.
    Using ranks instead of raw scores matters: cosine distance and ts_rank_cd live on
    different scales, but ranks are comparable. A chunk found by BOTH searches beats a chunk
    found by one. k = 60 is the value from the original RRF paper; larger k flattens the
    advantage of top ranks.
    """
    points: dict[UUID, float] = {}
    chunks: dict[UUID, RetrievedChunk] = {}
    for ranking in rankings:
        for rank, chunk in enumerate(ranking, start=1):
            points[chunk.chunk_id] = points.get(chunk.chunk_id, 0.0) + 1.0 / (k + rank)
            chunks.setdefault(chunk.chunk_id, chunk)
    # sorted() is stable, so equal scores keep first-seen order and results are deterministic.
    ordered = sorted(points, key=lambda cid: points[cid], reverse=True)
    return [ScoredChunk(chunks[cid], points[cid]) for cid in ordered[:limit]]
