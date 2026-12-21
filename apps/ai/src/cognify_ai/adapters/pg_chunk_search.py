"""ChunkSearch on pgvector + PostgreSQL full-text search, under Row-Level Security (§8.2).

Every query runs in a tenant transaction (RLS) AND filters on organization_id (defense in
depth; it also helps the planner). Only chunks of READY, non-deleted documents at their
current version are searchable, so a half-reindexed or deleted document never shows up.
"""

from collections.abc import Sequence
from typing import Any
from uuid import UUID

import structlog
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from cognify_ai.adapters.pg_ingestion_repository import tenant_transaction, vector_literal
from cognify_ai.domain.retrieval import RetrievedChunk

logger = structlog.get_logger(__name__)

_COLUMNS = """c.id, c.document_id, d.filename, c.chunk_index, c.page_number,
              c.section_title, c.content"""

_VISIBLE = """c.organization_id = :org
          AND d.deleted_at IS NULL AND d.status = 'READY' AND c.document_version = d.version
          AND (CAST(:doc_ids AS uuid[]) IS NULL OR c.document_id = ANY(CAST(:doc_ids AS uuid[])))"""

# The HNSW index is searched first and the filters applied afterwards, so a selective filter
# (one document, or a tenant with few chunks among many) could leave fewer than `limit` rows.
# pgvector >= 0.8 "iterative scans" keep scanning until enough rows pass the filters.
# `relaxed_order` may return near-ties slightly out of order, so we re-sort on distance.
_VECTOR_SQL = text(
    f"""
    SELECT id, document_id, filename, chunk_index, page_number, section_title, content
    FROM (
      SELECT {_COLUMNS}, c.embedding <=> CAST(:q AS vector) AS dist
      FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE {_VISIBLE}
      ORDER BY c.embedding <=> CAST(:q AS vector)
      LIMIT :limit
    ) s ORDER BY dist, id
    """  # noqa: S608 - only module constants are interpolated; values are bound parameters
)

# websearch_to_tsquery ANDs every word, which is too strict for a natural-language question
# (one word missing from a chunk and it never matches). Turning the ANDs into ORs lets
# ts_rank_cd do the ranking: chunks matching more of the words score higher.
_KEYWORD_SQL = text(
    f"""
    SELECT {_COLUMNS}
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id,
         LATERAL (SELECT replace(websearch_to_tsquery('english', :query)::text, ' & ', ' | ')
                         ::tsquery AS tsq) q
    WHERE {_VISIBLE} AND c.content_tsv @@ q.tsq
    ORDER BY ts_rank_cd(c.content_tsv, q.tsq) DESC, c.id
    LIMIT :limit
    """  # noqa: S608 - only module constants are interpolated; values are bound parameters
)


def _to_chunk(row: Any) -> RetrievedChunk:
    return RetrievedChunk(
        chunk_id=row.id,
        document_id=row.document_id,
        filename=row.filename,
        chunk_index=row.chunk_index,
        page_number=row.page_number,
        section_title=row.section_title,
        content=row.content,
    )


class PgChunkSearch:
    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine
        self._iterative_scan_supported = True

    async def _enable_iterative_scan(self, conn: AsyncConnection) -> None:
        """Turn on pgvector 0.8's iterative scans; older servers just search without them."""
        if not self._iterative_scan_supported:
            return
        try:
            async with conn.begin_nested():  # a SAVEPOINT, so a failure doesn't abort the query
                await conn.execute(
                    text("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)")
                )
        except DBAPIError:
            self._iterative_scan_supported = False
            logger.warning("pgvector_iterative_scan_unavailable", hint="upgrade pgvector to >= 0.8")

    async def vector_search(
        self,
        tenant_id: UUID,
        query_embedding: Sequence[float],
        *,
        limit: int,
        document_ids: Sequence[UUID] | None,
    ) -> list[RetrievedChunk]:
        async with tenant_transaction(self._engine, tenant_id) as conn:
            await self._enable_iterative_scan(conn)
            rows = await conn.execute(
                _VECTOR_SQL,
                {
                    "org": tenant_id,
                    "q": vector_literal(query_embedding),
                    "limit": limit,
                    "doc_ids": list(document_ids) if document_ids is not None else None,
                },
            )
            return [_to_chunk(r) for r in rows]

    async def keyword_search(
        self,
        tenant_id: UUID,
        query: str,
        *,
        limit: int,
        document_ids: Sequence[UUID] | None,
    ) -> list[RetrievedChunk]:
        async with tenant_transaction(self._engine, tenant_id) as conn:
            rows = await conn.execute(
                _KEYWORD_SQL,
                {
                    "org": tenant_id,
                    "query": query,
                    "limit": limit,
                    "doc_ids": list(document_ids) if document_ids is not None else None,
                },
            )
            return [_to_chunk(r) for r in rows]
