import asyncio
import uuid

from cognify_ai.adapters.fake_providers import FakeLLM
from cognify_ai.application.answer_question import AnswerQuestion, RetrievalParams
from cognify_ai.domain.generation import GenerationRequest, GenerationResult
from cognify_ai.domain.prompts import NOT_FOUND_MESSAGE
from cognify_ai.domain.retrieval import RetrievedChunk
from tests.unit.retrieval.helpers import FakeEmbedder, FakeSearch, FixedReranker, chunk

TENANT = uuid.uuid4()
PARAMS = RetrievalParams(relevance_threshold=0.0, final_top_k=3)


class ScriptedLLM(FakeLLM):
    def __init__(self, text: str) -> None:
        super().__init__()
        self.text = text

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        self.calls.append(request)
        return GenerationResult(self.text, 10, 5, "scripted")


def make(
    vector: list[RetrievedChunk],
    keyword: list[RetrievedChunk],
    scores: dict[str, float],
    llm: FakeLLM,
) -> AnswerQuestion:
    return AnswerQuestion(
        search=FakeSearch(vector, keyword),
        embedder=FakeEmbedder(),
        reranker=FixedReranker(scores),
        llm=llm,
        params=PARAMS,
    )


async def test_no_relevant_chunk_means_not_found_and_no_llm_call() -> None:
    llm = FakeLLM()
    uc = make([chunk("weather report")], [], {"weather report": -8.0}, llm)
    answer = await uc.answer(TENANT, "What is our refund policy?")
    assert answer.status == "not_found"
    assert answer.text == NOT_FOUND_MESSAGE
    assert answer.usage is None
    assert llm.calls == []  # the rule: never call the LLM without relevant context


async def test_empty_corpus_is_not_found_without_llm() -> None:
    llm = FakeLLM()
    answer = await make([], [], {}, llm).answer(TENANT, "anything")
    assert answer.status == "not_found" and llm.calls == []


async def test_relevant_chunks_are_cited() -> None:
    good = chunk("Refunds are accepted within 30 days.", filename="policy.pdf", page=2)
    llm = ScriptedLLM("Refunds are accepted within 30 days [1].")
    answer = await make([good], [good], {good.content: 5.0}, llm).answer(TENANT, "refund?")
    assert answer.status == "answered"
    assert [c.chunk for c in answer.citations] == [good]
    assert answer.usage is not None and answer.usage.model == "scripted"
    assert '<source id="1"' in llm.calls[0].user


async def test_only_chunks_over_threshold_reach_the_prompt() -> None:
    good, bad = chunk("good text"), chunk("bad text")
    llm = ScriptedLLM("ok [1]")
    uc = make([bad, good], [], {"good text": 3.0, "bad text": -1.0}, llm)
    await uc.answer(TENANT, "q")
    assert "good text" in llm.calls[0].user and "bad text" not in llm.calls[0].user


async def test_model_saying_insufficient_context_is_not_found() -> None:
    c = chunk("something")
    answer = await make([c], [], {"something": 2.0}, ScriptedLLM("INSUFFICIENT_CONTEXT")).answer(
        TENANT, "q"
    )
    assert answer.status == "not_found"


async def test_answer_without_a_valid_citation_is_not_presented_as_grounded() -> None:
    c = chunk("something")
    uc = make([c], [], {"something": 2.0}, ScriptedLLM("Confident claim with a fake cite [9]."))
    assert (await uc.answer(TENANT, "q")).status == "not_found"


async def test_tenant_comes_from_the_caller_argument() -> None:
    search = FakeSearch([chunk("a")], [])
    uc = AnswerQuestion(
        search=search,
        embedder=FakeEmbedder(),
        reranker=FixedReranker({}),
        llm=FakeLLM(),
        params=PARAMS,
    )
    await uc.retrieve(TENANT, "q")
    assert set(search.tenants) == {TENANT}


async def test_retrieve_reports_gating() -> None:
    a, b = chunk("a"), chunk("b")
    uc = make([a, b], [], {"a": 1.0}, FakeLLM())
    r = await uc.retrieve(TENANT, "q")
    assert [s.chunk for s in r.chunks] == [a]
    assert (r.candidates_considered, r.gated_out) == (2, 1)


async def test_inference_concurrency_is_bounded() -> None:
    import threading
    import time

    running = peak = 0
    lock = threading.Lock()

    class SlowEmbedder(FakeEmbedder):
        def embed_query(self, text: str) -> list[float]:
            nonlocal running, peak
            with lock:
                running += 1
                peak = max(peak, running)
            time.sleep(0.05)
            with lock:
                running -= 1
            return [0.0] * 384

    uc = AnswerQuestion(
        search=FakeSearch([], []),
        embedder=SlowEmbedder(),
        reranker=FixedReranker({}),
        llm=FakeLLM(),
        params=RetrievalParams(inference_concurrency=2),
    )
    await asyncio.gather(*(uc.retrieve(TENANT, "q") for _ in range(8)))
    assert peak == 2
