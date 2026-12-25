"""Real file -> real extraction -> real embedding model -> real Postgres -> real vector search.

Everything except Kafka and S3 (an in-memory store stands in). Needs the `ml` extra and the
COGNIFY_TEST_DB_* variables; skipped otherwise.
"""

import dataclasses
import importlib.util
import os
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from cognify_ai.adapters.extractors import extract
from cognify_ai.adapters.pg_ingestion_repository import PgIngestionRepository
from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from cognify_ai.application.ingest_document import IngestDocument
from cognify_ai.domain.file_types import DOCX, PDF
from tests.integration.test_pg_ingestion_repository import _async, seed_org_and_document
from tests.unit.ingestion.helpers import (
    SETTINGS,
    FakeStore,
    make_docx,
    make_pdf,
    request_for,
)

APP_URL = os.environ.get("COGNIFY_TEST_DB_APP_URL")
SYSTEM_URL = os.environ.get("COGNIFY_TEST_DB_SYSTEM_URL")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not (APP_URL and SYSTEM_URL), reason="COGNIFY_TEST_DB_* not set"),
    pytest.mark.skipif(
        importlib.util.find_spec("sentence_transformers") is None, reason="ml extra not installed"
    ),
]


async def test_ingested_documents_are_found_by_meaning() -> None:
    assert APP_URL and SYSTEM_URL
    app, system = create_async_engine(_async(APP_URL)), create_async_engine(_async(SYSTEM_URL))
    try:
        embedder = SentenceTransformerEmbedder("BAAI/bge-small-en-v1.5")
        embedder.load()
        repo, store = PgIngestionRepository(app), FakeStore()
        use_case = IngestDocument(
            repository=repo,
            store=store,
            extractor=extract,
            embedder=embedder,
            settings=dataclasses.replace(SETTINGS, chunk_target_tokens=120),
        )

        org, doc_pdf = await seed_org_and_document(system)
        _, doc_docx = uuid.uuid4(), uuid.uuid4()
        async with system.begin() as conn:  # second document in the same organization
            await conn.execute(
                text(
                    """INSERT INTO documents (id, organization_id, filename, mime_type, size_bytes,
                         checksum_sha256, storage_key, status, updated_at)
                       VALUES (:id, :org, 'g.docx', 'x', 10, :sum, :key, 'QUEUED', now())"""
                ),
                {
                    "id": doc_docx,
                    "org": org,
                    "sum": uuid.uuid4().hex * 2,
                    "key": f"tenants/{org}/documents/{doc_docx}/original",
                },
            )

        pdf = make_pdf(
            [
                "The refund policy allows returns within thirty days of purchase.",
                "Shipping to Europe usually takes five to seven business days.",
            ]
        )
        docx = make_docx(
            [
                ("Heading 1", "Security"),
                (
                    "Normal",
                    "All employees must enable two-factor authentication on company accounts.",
                ),
            ]
        )
        for doc, content, mime in ((doc_pdf, pdf, PDF), (doc_docx, docx, DOCX)):
            _, req = request_for(content, mime, document_id=doc, tenant=org)
            store.objects[req.storage_key] = content
            outcome = await use_case.run(org, req, attempt=1)
            assert outcome.status == "completed"

        query = embedder.embed(["How long do I have to send a product back?"])[0]
        vector = "[" + ",".join(f"{v:.8f}" for v in query) + "]"
        async with app.begin() as conn:
            await conn.execute(
                text("SELECT set_config('app.tenant_id', :t, true)"), {"t": str(org)}
            )
            rows = (
                await conn.execute(
                    text(
                        """SELECT content, page_number FROM document_chunks
                           ORDER BY embedding <=> CAST(:q AS vector) LIMIT 1"""
                    ),
                    {"q": vector},
                )
            ).all()
        assert "refund policy" in rows[0].content
        assert rows[0].page_number == 1
    finally:
        await app.dispose()
        await system.dispose()
