"""IngestionRepository on SQLAlchemy Core against the tables Prisma owns (ADR 0003).

Every method opens ONE transaction and first sets `app.tenant_id` with
set_config(..., true) (transaction-local), so Row-Level Security confines every
statement to the event's tenant, exactly like the NestJS API does.
"""

import json
import uuid
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from cognify_ai.domain.models import Chunk
from cognify_ai.ports.ingestion import DocumentState, JobState

_NAMESPACE = uuid.UUID("a3b1c9d2-7e54-4c0f-8a6e-2f9d1b3c5e77")


def _job_key(document_id: UUID, version: int) -> str:
    return f"{document_id}:{version}"


def _vector_literal(values: Sequence[float]) -> str:
    return "[" + ",".join(f"{v:.8f}" for v in values) + "]"


@asynccontextmanager
async def tenant_transaction(
    engine: AsyncEngine, tenant_id: UUID
) -> AsyncIterator[AsyncConnection]:
    """A transaction whose queries RLS limits to `tenant_id`."""
    async with engine.begin() as conn:
        await conn.execute(
            text("SELECT set_config('app.tenant_id', :tenant, true)"), {"tenant": str(tenant_id)}
        )
        yield conn


class PgIngestionRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    async def get_document_state(self, tenant_id: UUID, document_id: UUID) -> DocumentState | None:
        async with tenant_transaction(self._engine, tenant_id) as conn:
            row = (
                await conn.execute(
                    text("SELECT version, deleted_at FROM documents WHERE id = :id"),
                    {"id": document_id},
                )
            ).one_or_none()
        if row is None:
            return None
        return DocumentState(version=row.version, deleted=row.deleted_at is not None)

    async def begin_job(
        self, tenant_id: UUID, document_id: UUID, version: int, attempt: int
    ) -> JobState:
        key = _job_key(document_id, version)
        async with tenant_transaction(self._engine, tenant_id) as conn:
            row = (
                await conn.execute(
                    text(
                        """
                        INSERT INTO ingestion_jobs
                          (id, organization_id, document_id, document_version, idempotency_key,
                           status, attempt, updated_at)
                        VALUES (:id, :org, :doc, :ver, :key, 'RUNNING', :attempt, now())
                        ON CONFLICT (idempotency_key) DO UPDATE SET
                          status = CASE WHEN ingestion_jobs.status = 'SUCCEEDED'
                                        THEN ingestion_jobs.status ELSE 'RUNNING' END,
                          attempt = CASE WHEN ingestion_jobs.status = 'SUCCEEDED'
                                         THEN ingestion_jobs.attempt ELSE EXCLUDED.attempt END,
                          error_code = CASE WHEN ingestion_jobs.status = 'SUCCEEDED'
                                            THEN ingestion_jobs.error_code ELSE NULL END,
                          updated_at = now()
                        RETURNING status, chunk_count, page_count, embedding_model
                        """
                    ),
                    {
                        "id": uuid.uuid5(_NAMESPACE, key),
                        "org": tenant_id,
                        "doc": document_id,
                        "ver": version,
                        "key": key,
                        "attempt": attempt,
                    },
                )
            ).one()
        return JobState(
            succeeded=row.status == "SUCCEEDED",
            chunk_count=row.chunk_count,
            page_count=row.page_count,
            embedding_model=row.embedding_model,
        )

    async def store_chunks(
        self,
        tenant_id: UUID,
        document_id: UUID,
        version: int,
        chunks: Sequence[Chunk],
        embeddings: Sequence[Sequence[float]],
        *,
        embedding_model: str,
        page_count: int | None,
    ) -> bool:
        if len(chunks) != len(embeddings):
            raise ValueError("one embedding per chunk is required")
        async with tenant_transaction(self._engine, tenant_id) as conn:
            # FOR SHARE blocks a concurrent delete or version bump until we commit,
            # so we can't write chunks for a document that has just been superseded.
            doc = (
                await conn.execute(
                    text("SELECT version, deleted_at FROM documents WHERE id = :id FOR SHARE"),
                    {"id": document_id},
                )
            ).one_or_none()
            if doc is None or doc.deleted_at is not None or doc.version != version:
                return False

            await conn.execute(
                text("DELETE FROM document_chunks WHERE document_id = :doc"), {"doc": document_id}
            )
            await conn.execute(
                text(
                    """
                    INSERT INTO document_chunks
                      (id, organization_id, document_id, document_version, chunk_index,
                       content, token_count, page_number, section_title, embedding,
                       embedding_model, metadata)
                    VALUES
                      (:id, :org, :doc, :ver, :idx, :content, :tokens, :page, :section,
                       CAST(:embedding AS vector), :model, CAST(:metadata AS jsonb))
                    """
                ),
                [
                    {
                        # Deterministic: re-running the same job yields the same ids.
                        "id": uuid.uuid5(_NAMESPACE, f"{document_id}:{version}:{c.index}"),
                        "org": tenant_id,
                        "doc": document_id,
                        "ver": version,
                        "idx": c.index,
                        "content": c.content,
                        "tokens": c.token_count,
                        "page": c.page_number,
                        "section": c.section_title,
                        "embedding": _vector_literal(vec),
                        "model": embedding_model,
                        "metadata": json.dumps(c.metadata),
                    }
                    for c, vec in zip(chunks, embeddings, strict=True)
                ],
            )
            await conn.execute(
                text(
                    """
                    UPDATE ingestion_jobs
                    SET status = 'SUCCEEDED', chunk_count = :chunks, page_count = :pages,
                        embedding_model = :model, error_code = NULL,
                        finished_at = now(), updated_at = now()
                    WHERE idempotency_key = :key
                    """
                ),
                {
                    "chunks": len(chunks),
                    "pages": page_count,
                    "model": embedding_model,
                    "key": _job_key(document_id, version),
                },
            )
        return True

    async def fail_job(self, tenant_id: UUID, document_id: UUID, version: int, code: str) -> None:
        async with tenant_transaction(self._engine, tenant_id) as conn:
            await conn.execute(
                text(
                    """
                    UPDATE ingestion_jobs
                    SET status = 'FAILED', error_code = :code,
                        finished_at = now(), updated_at = now()
                    WHERE idempotency_key = :key AND status <> 'SUCCEEDED'
                    """
                ),
                {"code": code[:64], "key": _job_key(document_id, version)},
            )

    async def purge_document(self, tenant_id: UUID, document_id: UUID) -> int:
        async with tenant_transaction(self._engine, tenant_id) as conn:
            result = await conn.execute(
                text("DELETE FROM document_chunks WHERE document_id = :doc"), {"doc": document_id}
            )
            await conn.execute(
                text("DELETE FROM ingestion_jobs WHERE document_id = :doc"), {"doc": document_id}
            )
        return result.rowcount
