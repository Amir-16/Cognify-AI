"""The worker's SQL against real Postgres with the real schema, roles and Row-Level Security.

Run:  eval "$(TEST_DATABASE_URL=<superuser url> node scripts/prepare-test-db.mjs)"
      uv --directory apps/ai run pytest -m integration
Skipped automatically when COGNIFY_TEST_DB_APP_URL is not set.
"""

import os
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from cognify_ai.adapters.pg_ingestion_repository import PgIngestionRepository
from cognify_ai.domain.models import Chunk

APP_URL = os.environ.get("COGNIFY_TEST_DB_APP_URL")
SYSTEM_URL = os.environ.get("COGNIFY_TEST_DB_SYSTEM_URL")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not (APP_URL and SYSTEM_URL), reason="COGNIFY_TEST_DB_* not set"),
]


def _async(url: str) -> str:
    return url.replace("postgresql://", "postgresql+psycopg://", 1)


@pytest.fixture
async def app_engine() -> AsyncIterator[AsyncEngine]:
    assert APP_URL
    engine = create_async_engine(_async(APP_URL))
    yield engine
    await engine.dispose()


@pytest.fixture
async def system_engine() -> AsyncIterator[AsyncEngine]:
    assert SYSTEM_URL
    engine = create_async_engine(_async(SYSTEM_URL))
    yield engine
    await engine.dispose()


async def seed_org_and_document(
    system: AsyncEngine, *, version: int = 1
) -> tuple[uuid.UUID, uuid.UUID]:
    org, doc = uuid.uuid4(), uuid.uuid4()
    async with system.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO organizations (id, name, slug, updated_at)"
                " VALUES (:id, 'T', :slug, now())"
            ),
            {"id": org, "slug": f"t-{org.hex[:10]}"},
        )
        await conn.execute(
            text(
                """INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes,
                     checksum_sha256, storage_key, version, status, updated_at)
                   VALUES (:id, :org, 'f.txt', 'text/plain', 10, :sum, :key, :ver,
                           'QUEUED', now())"""
            ),
            {
                "id": doc,
                "org": org,
                "sum": uuid.uuid4().hex * 2,
                "key": f"tenants/{org}/documents/{doc}/original",
                "ver": version,
            },
        )
    return org, doc


def make_chunks(n: int, *, vector_size: int = 384) -> tuple[list[Chunk], list[list[float]]]:
    chunks = [
        Chunk(
            index=i,
            content=f"chunk {i} content",
            token_count=3,
            page_number=i + 1,
            section_title="Intro" if i == 0 else None,
            metadata={"page_end": i + 2},
        )
        for i in range(n)
    ]
    vectors = [[(i + 1) / 1000] * vector_size for i in range(n)]
    return chunks, vectors


async def count(system: AsyncEngine, sql: str, **params: Any) -> int:
    async with system.connect() as conn:
        return int((await conn.execute(text(sql), params)).scalar_one())


async def test_job_lifecycle_is_idempotent(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine)

    first = await repo.begin_job(org, doc, 1, attempt=1)
    again = await repo.begin_job(org, doc, 1, attempt=2)  # a retry reuses the same job row
    assert not first.succeeded and not again.succeeded
    assert (
        await count(
            system_engine, "SELECT count(*) FROM ingestion_jobs WHERE document_id = :d", d=doc
        )
        == 1
    )
    assert (
        await count(
            system_engine, "SELECT attempt FROM ingestion_jobs WHERE document_id = :d", d=doc
        )
        == 2
    )

    chunks, vectors = make_chunks(3)
    assert await repo.store_chunks(org, doc, 1, chunks, vectors, embedding_model="m", page_count=3)

    done = await repo.begin_job(org, doc, 1, attempt=3)  # a redelivery after success
    assert (done.succeeded, done.chunk_count, done.page_count, done.embedding_model) == (
        True,
        3,
        3,
        "m",
    )
    assert (
        await count(
            system_engine, "SELECT attempt FROM ingestion_jobs WHERE document_id = :d", d=doc
        )
        == 2
    )


async def test_chunks_are_stored_with_vectors_and_replaced_on_rerun(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine)
    await repo.begin_job(org, doc, 1, attempt=1)

    chunks, vectors = make_chunks(4)
    assert await repo.store_chunks(
        org, doc, 1, chunks, vectors, embedding_model="m", page_count=None
    )
    # Re-running the same job (crash before reporting) must not duplicate anything.
    assert await repo.store_chunks(
        org, doc, 1, chunks[:2], vectors[:2], embedding_model="m", page_count=None
    )

    assert (
        await count(
            system_engine, "SELECT count(*) FROM document_chunks WHERE document_id = :d", d=doc
        )
        == 2
    )
    async with system_engine.connect() as conn:
        row = (
            await conn.execute(
                text(
                    """SELECT organization_id, content, token_count, page_number, section_title,
                              vector_dims(embedding) AS dims, embedding_model, metadata,
                              content_tsv @@ to_tsquery('english', 'content') AS searchable
                       FROM document_chunks WHERE document_id = :d AND chunk_index = 0"""
                ),
                {"d": doc},
            )
        ).one()
    assert row.organization_id == org
    assert (row.content, row.token_count, row.page_number, row.section_title) == (
        "chunk 0 content",
        3,
        1,
        "Intro",
    )
    assert (row.dims, row.embedding_model, row.metadata, row.searchable) == (
        384,
        "m",
        {"page_end": 2},
        True,
    )


async def test_nothing_is_written_for_a_superseded_or_deleted_document(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine, version=2)
    chunks, vectors = make_chunks(2)
    # An old (version 1) run finishing after a retry bumped the version to 2.
    assert not await repo.store_chunks(
        org, doc, 1, chunks, vectors, embedding_model="m", page_count=None
    )

    async with system_engine.begin() as conn:
        await conn.execute(
            text("UPDATE documents SET deleted_at = now() WHERE id = :d"), {"d": doc}
        )
    assert not await repo.store_chunks(
        org, doc, 2, chunks, vectors, embedding_model="m", page_count=None
    )
    assert (
        await count(
            system_engine, "SELECT count(*) FROM document_chunks WHERE document_id = :d", d=doc
        )
        == 0
    )

    state = await repo.get_document_state(org, doc)
    assert state is not None and state.deleted and state.version == 2


async def test_wrong_vector_size_is_rejected_by_the_database(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine)
    chunks, vectors = make_chunks(1, vector_size=10)
    with pytest.raises(Exception, match="dimensions"):
        await repo.store_chunks(org, doc, 1, chunks, vectors, embedding_model="m", page_count=None)
    assert (
        await count(
            system_engine, "SELECT count(*) FROM document_chunks WHERE document_id = :d", d=doc
        )
        == 0
    )


async def test_failed_jobs_can_be_resumed_but_succeeded_ones_stay_succeeded(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine)
    await repo.begin_job(org, doc, 1, attempt=1)
    await repo.fail_job(org, doc, 1, "CORRUPT_FILE")
    assert (
        await count(
            system_engine,
            "SELECT count(*) FROM ingestion_jobs"
            " WHERE error_code = 'CORRUPT_FILE' AND document_id = :d",
            d=doc,
        )
        == 1
    )

    assert not (await repo.begin_job(org, doc, 1, attempt=2)).succeeded  # DLQ replay can retry
    chunks, vectors = make_chunks(1)
    await repo.store_chunks(org, doc, 1, chunks, vectors, embedding_model="m", page_count=None)
    await repo.fail_job(org, doc, 1, "LATE_FAILURE")  # must not undo a success
    assert (
        await count(
            system_engine,
            "SELECT count(*) FROM ingestion_jobs WHERE status = 'SUCCEEDED' AND document_id = :d",
            d=doc,
        )
        == 1
    )


async def test_purge_removes_chunks_and_jobs(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org, doc = await seed_org_and_document(system_engine)
    await repo.begin_job(org, doc, 1, attempt=1)
    chunks, vectors = make_chunks(3)
    await repo.store_chunks(org, doc, 1, chunks, vectors, embedding_model="m", page_count=None)

    assert await repo.purge_document(org, doc) == 3
    assert await repo.purge_document(org, doc) == 0  # idempotent
    assert (
        await count(
            system_engine, "SELECT count(*) FROM ingestion_jobs WHERE document_id = :d", d=doc
        )
        == 0
    )


async def test_one_tenants_worker_context_cannot_touch_anothers_data(
    app_engine: AsyncEngine, system_engine: AsyncEngine
) -> None:
    repo = PgIngestionRepository(app_engine)
    org_a, doc_a = await seed_org_and_document(system_engine)
    org_b, _ = await seed_org_and_document(system_engine)
    await repo.begin_job(org_a, doc_a, 1, attempt=1)
    chunks, vectors = make_chunks(2)
    await repo.store_chunks(org_a, doc_a, 1, chunks, vectors, embedding_model="m", page_count=None)

    # An event claiming tenant B but naming A's document: RLS makes it invisible.
    assert await repo.get_document_state(org_b, doc_a) is None
    assert not await repo.store_chunks(
        org_b, doc_a, 1, chunks, vectors, embedding_model="x", page_count=None
    )
    assert await repo.purge_document(org_b, doc_a) == 0

    assert (
        await count(
            system_engine, "SELECT count(*) FROM document_chunks WHERE document_id = :d", d=doc_a
        )
        == 2
    )
