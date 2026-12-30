"""Phase 5: every metered operation is reported to the API, including on failure."""

import pytest
from fastapi.testclient import TestClient

from cognify_ai.adapters.fake_providers import FakeLLM
from cognify_ai.application.answer_question import AnswerQuestion, RetrievalParams
from cognify_ai.domain.generation import LlmRateLimitedError, LlmUnavailableError
from cognify_ai.domain.usage import UsageLedger
from tests.unit.retrieval.helpers import FakeEmbedder, FakeSearch, FixedReranker, chunk
from tests.unit.retrieval.test_chat_stream import (
    DOC,
    HISTORY,
    CondensingLLM,
    client,
    make,
    parse_sse,
)
from tests.unit.retrieval.test_internal_api import TENANT, auth

__all__ = ["client"]  # the fixture is reused from the chat stream tests


async def test_a_followup_records_condense_embedding_rerank_and_generate() -> None:
    ledger = UsageLedger()
    uc = make(CondensingLLM("What is the refund window?"))
    _ = [e async for e in uc.answer_stream(TENANT, "and how long?", history=HISTORY, ledger=ledger)]
    kinds = [op.kind for op in ledger.operations]
    assert kinds == ["llm.condense", "embedding.query", "rerank", "llm.generate"]
    by_kind = {op.kind: op for op in ledger.operations}
    assert (by_kind["llm.generate"].input_tokens, by_kind["llm.generate"].output_tokens) == (11, 7)
    assert by_kind["embedding.query"].model == "fake"
    assert by_kind["embedding.query"].input_tokens == 5  # tokens of the condensed question
    assert by_kind["rerank"].units == 1  # one (question, passage) pair scored


async def test_nothing_relevant_is_metered_without_any_llm_call() -> None:
    ledger = UsageLedger()
    llm = CondensingLLM("q")
    uc = make(llm, scores={DOC: -9.0})
    _ = [e async for e in uc.answer_stream(TENANT, "weather?", ledger=ledger)]
    assert [op.kind for op in ledger.operations] == ["embedding.query", "rerank"]
    assert llm.calls == []


async def test_non_streaming_answer_is_metered_too() -> None:
    ledger = UsageLedger()
    uc = AnswerQuestion(
        search=FakeSearch([chunk(DOC)], []),
        embedder=FakeEmbedder(),
        reranker=FixedReranker({DOC: 4.0}),
        llm=FakeLLM(),
        params=RetrievalParams(relevance_threshold=0.0),
    )
    answer = await uc.answer(TENANT, "refunds?", ledger=ledger)
    assert answer.status == "answered"
    assert [op.kind for op in ledger.operations] == ["embedding.query", "rerank", "llm.generate"]


async def test_unreported_provider_tokens_count_as_zero_not_as_a_guess() -> None:
    ledger = UsageLedger()
    ledger.add("llm.generate", "m", input_tokens=None, output_tokens=None)
    assert (ledger.operations[0].input_tokens, ledger.operations[0].output_tokens) == (0, 0)


def test_the_stream_reports_operations_before_done(client: TestClient) -> None:
    res = client.post("/internal/v1/answer/stream", json={"question": "refunds?"}, headers=auth())
    events = parse_sse(res.text)
    assert [n for n, _ in events][-2:] == ["operations", "done"]
    ops = dict(events)["operations"]["operations"]
    assert {o["kind"] for o in ops} == {"embedding.query", "rerank", "llm.generate"}
    assert all(set(o) == {"kind", "model", "inputTokens", "outputTokens", "units"} for o in ops)


class FailingLLM(CondensingLLM):
    def __init__(self, error: LlmUnavailableError) -> None:
        super().__init__("q")
        self.error = error

    async def generate(self, request):  # type: ignore[no-untyped-def]
        raise self.error

    async def stream(self, request):  # type: ignore[no-untyped-def]
        raise self.error
        yield  # pragma: no cover


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (LlmUnavailableError("timeout"), "llm_unavailable"),
        (LlmRateLimitedError("rate_limited", retry_after_s=5), "llm_rate_limited"),
    ],
)
def test_a_failed_answer_still_reports_the_work_it_did(
    error: LlmUnavailableError, code: str
) -> None:
    from fastapi import FastAPI

    from cognify_ai.api.app import create_app
    from cognify_ai.api.routers.internal import get_answerer
    from tests.conftest import make_settings
    from tests.unit.retrieval.test_internal_api import SECRET

    app: FastAPI = create_app(make_settings(INTERNAL_JWT_SECRET=SECRET))
    app.dependency_overrides[get_answerer] = lambda: make(FailingLLM(error))
    with TestClient(app, raise_server_exceptions=False) as c:
        res = c.post("/internal/v1/answer/stream", json={"question": "refunds?"}, headers=auth())
    events = parse_sse(res.text)
    assert [n for n, _ in events][-2:] == ["operations", "error"]
    assert dict(events)["error"]["code"] == code
    kinds = {o["kind"] for o in dict(events)["operations"]["operations"]}
    assert kinds == {"embedding.query", "rerank"}  # retrieval happened; no tokens were reported


def test_non_streaming_rate_limit_is_a_429_with_retry_after() -> None:
    from fastapi import FastAPI

    from cognify_ai.api.app import create_app
    from cognify_ai.api.routers.internal import get_answerer
    from tests.conftest import make_settings
    from tests.unit.retrieval.test_internal_api import SECRET

    app: FastAPI = create_app(make_settings(INTERNAL_JWT_SECRET=SECRET))
    err = LlmRateLimitedError("rate_limited", retry_after_s=12)
    app.dependency_overrides[get_answerer] = lambda: make(FailingLLM(err))
    with TestClient(app, raise_server_exceptions=False) as c:
        res = c.post("/internal/v1/answer", json={"question": "refunds?"}, headers=auth())
    assert res.status_code == 429 and res.headers["retry-after"] == "12"
