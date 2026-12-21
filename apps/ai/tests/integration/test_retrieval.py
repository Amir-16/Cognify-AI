"""Real Postgres + pgvector + real models: tenant isolation, visibility rules, quality baseline.

Needs the `ml` extra and the COGNIFY_TEST_DB_* variables; skipped otherwise.
"""

import importlib.util
import json
import os
import uuid
from collections.abc import AsyncIterator

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from cognify_ai.adapters.cross_encoder_reranker import CrossEncoderReranker
from cognify_ai.adapters.pg_chunk_search import PgChunkSearch
from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from tests.eval.runner import BASELINE, EMBEDDING_MODEL, RERANK_MODEL, build_corpus, evaluate
from tests.integration.test_pg_ingestion_repository import _async

APP_URL = os.environ.get("COGNIFY_TEST_DB_APP_URL")
SYSTEM_URL = os.environ.get("COGNIFY_TEST_DB_SYSTEM_URL")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not (APP_URL and SYSTEM_URL), reason="COGNIFY_TEST_DB_* not set"),
    pytest.mark.skipif(
        importlib.util.find_spec("sentence_transformers") is None, reason="ml extra not installed"
    ),
]


@pytest.fixture(scope="module")
def embedder() -> SentenceTransformerEmbedder:
    e = SentenceTransformerEmbedder(EMBEDDING_MODEL)
    e.load()
    return e


@pytest.fixture(scope="module")
def reranker() -> CrossEncoderReranker:
    r = CrossEncoderReranker(RERANK_MODEL)
    r.load()
    return r


@pytest.fixture
async def engines() -> AsyncIterator[tuple[AsyncEngine, AsyncEngine]]:
    assert APP_URL and SYSTEM_URL
    app, system = create_async_engine(_async(APP_URL)), create_async_engine(_async(SYSTEM_URL))
    yield app, system
    await app.dispose()
    await system.dispose()


async def _search_all(
    search: PgChunkSearch,
    embedder: SentenceTransformerEmbedder,
    tenant: uuid.UUID,
    query: str,
    document_ids: list[uuid.UUID] | None = None,
) -> list[str]:
    vec = embedder.embed_query(query)
    v = await search.vector_search(tenant, vec, limit=50, document_ids=document_ids)
    k = await search.keyword_search(tenant, query, limit=50, document_ids=document_ids)
    return [c.filename for c in v] + [c.filename for c in k]


async def test_tenants_cannot_see_each_others_chunks(
    engines: tuple[AsyncEngine, AsyncEngine], embedder: SentenceTransformerEmbedder
) -> None:
    app, system = engines
    tenant_a = await build_corpus(app, system, embedder)
    async with system.begin() as conn:  # tenant B owns ONE document with unique content
        org_b, doc_b = uuid.uuid4(), uuid.uuid4()
        await conn.execute(
            text("INSERT INTO organizations (id, name, slug, updated_at) VALUES (:i,'B',:s,now())"),
            {"i": org_b, "s": f"b-{org_b.hex[:8]}"},
        )
        await conn.execute(
            text(
                """INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes,
                     checksum_sha256, storage_key, status, updated_at)
                   VALUES (:d, :o, 'secret-b.txt', 'text/plain', 1, :sum, :key, 'READY', now())"""
            ),
            {
                "d": doc_b,
                "o": org_b,
                "sum": uuid.uuid4().hex * 2,
                "key": f"tenants/{org_b}/documents/{doc_b}/original",
            },
        )
        vec = "[" + ",".join(["0.05"] * 384) + "]"
        await conn.execute(
            text(
                """INSERT INTO document_chunks (id, organization_id, document_id, document_version,
                     chunk_index, content, token_count, embedding, embedding_model)
                   VALUES (gen_random_uuid(), :o, :d, 1, 0, 'zebra launch codes refund policy',
                           5, CAST(:v AS vector), 'm')"""
            ),
            {"o": org_b, "d": doc_b, "v": vec},
        )
    search = PgChunkSearch(app)

    seen_by_a = await _search_all(search, embedder, tenant_a, "zebra launch codes refund policy")
    assert seen_by_a and "secret-b.txt" not in seen_by_a  # A never sees B's data...
    seen_by_b = await _search_all(search, embedder, org_b, "refund policy")
    assert set(seen_by_b) == {"secret-b.txt"}  # ...and B never sees A's refund policy
    # Asking for another tenant's document id by name matches nothing instead of leaking.
    async with system.begin() as conn:
        doc_a = (
            await conn.execute(
                text("SELECT id FROM documents WHERE organization_id=:o LIMIT 1"), {"o": tenant_a}
            )
        ).scalar_one()
    assert await _search_all(search, embedder, org_b, "refund", document_ids=[doc_a]) == []


async def test_only_ready_current_undeleted_documents_are_searchable(
    engines: tuple[AsyncEngine, AsyncEngine], embedder: SentenceTransformerEmbedder
) -> None:
    app, system = engines
    tenant = await build_corpus(app, system, embedder)
    search = PgChunkSearch(app)
    assert "refund-policy.txt" in await _search_all(search, embedder, tenant, "refund")

    async def mark(sql: str, name: str) -> None:
        async with system.begin() as conn:
            await conn.execute(
                text(f"UPDATE documents SET {sql} WHERE organization_id=:o AND filename=:n"),  # noqa: S608
                {"o": tenant, "n": name},
            )

    await mark("deleted_at = now()", "refund-policy.txt")  # soft-deleted
    await mark("status = 'FAILED'", "security-handbook.txt")  # not ready
    await mark("version = 2", "travel-expenses.txt")  # chunks are from version 1: stale
    names = set(await _search_all(search, embedder, tenant, "refund security hotel expenses"))
    assert names.isdisjoint({"refund-policy.txt", "security-handbook.txt", "travel-expenses.txt"})
    assert names  # other documents are still found


async def test_keyword_search_finds_exact_codes_and_document_filter_works(
    engines: tuple[AsyncEngine, AsyncEngine], embedder: SentenceTransformerEmbedder
) -> None:
    app, system = engines
    tenant = await build_corpus(app, system, embedder)
    search = PgChunkSearch(app)
    hits = await search.keyword_search(
        tenant, "what does ERR-4091 mean", limit=5, document_ids=None
    )
    assert hits and hits[0].filename == "support-runbook.txt"

    async with system.begin() as conn:
        pricing = (
            await conn.execute(
                text(
                    "SELECT id FROM documents"
                    " WHERE organization_id=:o AND filename='pricing-plans.txt'"
                ),
                {"o": tenant},
            )
        ).scalar_one()
    only = await _search_all(search, embedder, tenant, "refund policy", document_ids=[pricing])
    assert set(only) == {"pricing-plans.txt"}
    assert await search.keyword_search(tenant, "the of and", limit=5, document_ids=None) == []


async def test_retrieval_quality_has_not_regressed(
    engines: tuple[AsyncEngine, AsyncEngine],
    embedder: SentenceTransformerEmbedder,
    reranker: CrossEncoderReranker,
) -> None:
    """Compare with tests/eval/baseline.json; update it only for an intended change."""
    app, system = engines
    report = await evaluate(app, system, embedder, reranker)
    baseline = json.loads(BASELINE.read_text())
    tolerance = 0.06  # one question out of ~19
    for name, metrics in baseline["configs"].items():
        for metric, expected in metrics.items():
            assert report["configs"][name][metric] >= expected - tolerance, (name, metric)
    assert (
        report["gate"]["refusal"] >= baseline["gate"]["refusal"] - 0.01
    )  # never answer out-of-scope
    assert report["gate"]["answerable_pass"] >= baseline["gate"]["answerable_pass"] - tolerance
