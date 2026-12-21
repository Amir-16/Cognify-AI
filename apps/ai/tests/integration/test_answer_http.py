"""The whole ai-api over HTTP: internal JWT -> real models -> real Postgres -> cited answer.

Only the LLM is fake (no API key or network call). Needs the `ml` extra and COGNIFY_TEST_DB_*.
"""

import importlib.util
import os
import time
import uuid
from collections.abc import Iterator

import jwt
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import create_async_engine

from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from cognify_ai.api.app import create_app
from cognify_ai.config import Settings
from tests.conftest import make_settings
from tests.eval.runner import EMBEDDING_MODEL, build_corpus
from tests.integration.test_pg_ingestion_repository import _async

APP_URL = os.environ.get("COGNIFY_TEST_DB_APP_URL")
SYSTEM_URL = os.environ.get("COGNIFY_TEST_DB_SYSTEM_URL")
SECRET = "k" * 40

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not (APP_URL and SYSTEM_URL), reason="COGNIFY_TEST_DB_* not set"),
    pytest.mark.skipif(
        importlib.util.find_spec("sentence_transformers") is None, reason="ml extra not installed"
    ),
]


def bearer(tenant: uuid.UUID) -> dict[str, str]:
    now = int(time.time())
    token = jwt.encode(
        {
            "sub": str(uuid.uuid4()),
            "tid": str(tenant),
            "iss": "cognify-api",
            "aud": "cognify-ai",
            "iat": now,
            "exp": now + 60,
        },
        SECRET,
        algorithm="HS256",
    )
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(scope="module")
def tenant() -> uuid.UUID:
    import asyncio

    async def setup() -> uuid.UUID:
        assert APP_URL and SYSTEM_URL
        app, system = create_async_engine(_async(APP_URL)), create_async_engine(_async(SYSTEM_URL))
        try:
            embedder = SentenceTransformerEmbedder(EMBEDDING_MODEL)
            embedder.load()
            return await build_corpus(app, system, embedder)
        finally:
            await app.dispose()
            await system.dispose()

    return asyncio.run(setup())


@pytest.fixture
def client() -> Iterator[TestClient]:
    assert APP_URL
    settings: Settings = make_settings(DATABASE_URL=APP_URL, INTERNAL_JWT_SECRET=SECRET)
    with TestClient(create_app(settings), raise_server_exceptions=False) as c:
        yield c


def test_answerable_question_gets_a_cited_answer(client: TestClient, tenant: uuid.UUID) -> None:
    res = client.post(
        "/internal/v1/answer",
        json={"question": "How long do I have to send a product back?"},
        headers=bearer(tenant),
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["status"] == "answered"
    assert body["citations"][0]["filename"] == "refund-policy.txt"
    assert "thirty days" in body["citations"][0]["snippet"].lower()
    assert "[1]" in body["answer"]


def test_out_of_scope_question_is_refused_without_calling_the_llm(
    client: TestClient, tenant: uuid.UUID
) -> None:
    res = client.post(
        "/internal/v1/answer",
        json={"question": "What is the capital of France?"},
        headers=bearer(tenant),
    )
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "not_found"
    assert body["citations"] == []
    assert body["usage"] is None  # no usage = the LLM was never called


def test_another_tenant_gets_nothing_from_this_corpus(client: TestClient) -> None:
    res = client.post(
        "/internal/v1/answer",
        json={"question": "How long do I have to send a product back?"},
        headers=bearer(uuid.uuid4()),
    )
    assert res.json()["status"] == "not_found"
