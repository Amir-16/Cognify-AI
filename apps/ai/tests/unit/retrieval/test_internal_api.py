import time
import uuid
from collections.abc import Iterator
from typing import Any

import jwt
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from cognify_ai.adapters.fake_providers import FakeLLM
from cognify_ai.api.app import create_app
from cognify_ai.api.internal_auth import verify_internal_token
from cognify_ai.api.routers.internal import get_answerer
from cognify_ai.application.answer_question import AnswerQuestion, RetrievalParams
from cognify_ai.domain.generation import LlmUnavailableError
from tests.conftest import make_settings
from tests.unit.retrieval.helpers import FakeEmbedder, FakeSearch, FixedReranker, chunk

SECRET = "s" * 40
TENANT, USER = uuid.uuid4(), uuid.uuid4()


def token(**overrides: Any) -> str:
    now = int(time.time())
    claims: dict[str, Any] = {
        "sub": str(USER),
        "tid": str(TENANT),
        "rid": "req-1",
        "iss": "cognify-api",
        "aud": "cognify-ai",
        "iat": now,
        "exp": now + 60,
    }
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, overrides.get("_secret", SECRET), algorithm="HS256")


def test_valid_token_yields_caller() -> None:
    caller = verify_internal_token(token(), SECRET)
    assert (caller.tenant_id, caller.user_id, caller.request_id) == (TENANT, USER, "req-1")


@pytest.mark.parametrize(
    "bad",
    [
        token(exp=int(time.time()) - 5),  # expired
        token(aud="someone-else"),
        token(iss="evil"),
        token(tid=None),  # tenant claim missing
        token(exp=int(time.time()) + 3600),  # lives too long
        jwt.encode({"sub": str(USER), "tid": str(TENANT)}, key="", algorithm="none"),
    ],
)
def test_bad_tokens_are_rejected(bad: str) -> None:
    with pytest.raises((jwt.PyJWTError, ValueError)):
        verify_internal_token(bad, SECRET)


def test_wrong_secret_is_rejected() -> None:
    forged = jwt.encode(
        {
            "sub": str(USER),
            "tid": str(TENANT),
            "iss": "cognify-api",
            "aud": "cognify-ai",
            "iat": int(time.time()),
            "exp": int(time.time()) + 60,
        },
        "x" * 40,
        algorithm="HS256",
    )
    with pytest.raises(jwt.PyJWTError):
        verify_internal_token(forged, SECRET)


@pytest.fixture
def app() -> FastAPI:
    return create_app(make_settings(INTERNAL_JWT_SECRET=SECRET))


@pytest.fixture
def search() -> FakeSearch:
    return FakeSearch([chunk("Refunds within 30 days.", filename="policy.pdf", page=3)], [])


@pytest.fixture
def client(app: FastAPI, search: FakeSearch) -> Iterator[TestClient]:
    answerer = AnswerQuestion(
        search=search,
        embedder=FakeEmbedder(),
        reranker=FixedReranker({"Refunds within 30 days.": 4.0}),
        llm=FakeLLM(),
        params=RetrievalParams(relevance_threshold=0.0),
    )
    app.dependency_overrides[get_answerer] = lambda: answerer
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


def auth(**kw: Any) -> dict[str, str]:
    return {"Authorization": f"Bearer {token(**kw)}"}


def test_answer_requires_a_token(client: TestClient) -> None:
    assert client.post("/internal/v1/answer", json={"question": "hi"}).status_code == 401
    bad = {"Authorization": "Bearer not-a-jwt"}
    assert (
        client.post("/internal/v1/answer", json={"question": "hi"}, headers=bad).status_code == 401
    )


def test_answer_returns_cited_answer_in_camel_case(client: TestClient, search: FakeSearch) -> None:
    res = client.post("/internal/v1/answer", json={"question": "refund?"}, headers=auth())
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "answered"
    assert body["promptVersion"] == "answer_v1"
    cite = body["citations"][0]
    assert (cite["number"], cite["filename"], cite["pageNumber"]) == (1, "policy.pdf", 3)
    assert search.tenants and set(search.tenants) == {TENANT}  # tenant came from the token


def test_body_cannot_choose_the_tenant(client: TestClient) -> None:
    res = client.post(
        "/internal/v1/answer",
        json={"question": "refund?", "tenantId": str(uuid.uuid4())},
        headers=auth(),
    )
    assert res.status_code == 422


def test_question_limits(client: TestClient) -> None:
    for q in ("", "   ", "x" * 2001):
        assert (
            client.post("/internal/v1/answer", json={"question": q}, headers=auth()).status_code
            == 422
        )


def test_llm_outage_is_a_503_problem_without_details(app: FastAPI) -> None:
    class Down(FakeLLM):
        async def generate(self, request: Any) -> Any:
            raise LlmUnavailableError("provider_error_500")

    answerer = AnswerQuestion(
        search=FakeSearch([chunk("a")], []),
        embedder=FakeEmbedder(),
        reranker=FixedReranker({"a": 3.0}),
        llm=Down(),
        params=RetrievalParams(relevance_threshold=0),
    )
    app.dependency_overrides[get_answerer] = lambda: answerer
    with TestClient(app, raise_server_exceptions=False) as c:
        res = c.post("/internal/v1/answer", json={"question": "q"}, headers=auth())
    assert res.status_code == 503
    assert "provider_error" not in res.text


def test_without_a_configured_secret_everything_is_refused() -> None:
    app = create_app(make_settings())
    with TestClient(app, raise_server_exceptions=False) as c:
        assert (
            c.post("/internal/v1/answer", json={"question": "q"}, headers=auth()).status_code == 401
        )


def test_retrieve_returns_scores(client: TestClient) -> None:
    res = client.post("/internal/v1/retrieve", json={"question": "refund?"}, headers=auth())
    assert res.status_code == 200
    assert res.json()["chunks"][0]["score"] == 4.0
