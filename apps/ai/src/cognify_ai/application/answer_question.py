"""Retrieval and grounded answering (guidelines §8.2, §8.3, §7.5).

Pipeline: embed query -> vector + keyword search -> RRF -> cross-encoder rerank ->
relevance gate -> (only if something passed) prompt -> LLM -> citation validation.
"""

import asyncio
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

import structlog

from cognify_ai.domain.citations import validate_citations
from cognify_ai.domain.generation import GenerationRequest, LlmUnavailableError
from cognify_ai.domain.prompts import (
    CONDENSE_SYSTEM_PROMPT,
    INSUFFICIENT_CONTEXT,
    NOT_FOUND_MESSAGE,
    PROMPT_VERSION,
    HistoryTurn,
    build_answer_prompt,
    build_condense_prompt,
)
from cognify_ai.domain.retrieval import RetrievedChunk, ScoredChunk, rrf_fuse
from cognify_ai.domain.usage import UsageLedger
from cognify_ai.ports.retrieval import ChunkSearch, LLMProvider, QueryEmbedder, Reranker

logger = structlog.get_logger(__name__)


@dataclass(frozen=True, slots=True)
class RetrievalParams:
    vector_top_k: int = 30
    keyword_top_k: int = 30
    rerank_candidates: int = 20
    final_top_k: int = 6
    relevance_threshold: float = -7.0
    max_context_chars: int = 12_000
    max_output_tokens: int = 1024
    # Switches used by the evaluation to compare configurations.
    use_keyword: bool = True
    use_rerank: bool = True


@dataclass(frozen=True, slots=True)
class Retrieval:
    chunks: list[ScoredChunk]  # best first; after the gate, only relevant chunks
    candidates_considered: int
    gated_out: int  # candidates that scored below the relevance threshold


@dataclass(frozen=True, slots=True)
class Citation:
    number: int
    chunk: RetrievedChunk
    score: float


@dataclass(frozen=True, slots=True)
class Usage:
    model: str
    input_tokens: int | None
    output_tokens: int | None


@dataclass(frozen=True, slots=True)
class Answer:
    status: Literal["answered", "not_found"]
    text: str
    citations: list[Citation]
    prompt_version: str
    usage: Usage | None  # None when the LLM was not called


@dataclass(frozen=True, slots=True)
class StreamMeta:
    """First event: what was actually searched (the condensed question, for follow-ups)."""

    search_query: str
    condensed: bool


@dataclass(frozen=True, slots=True)
class StreamToken:
    text: str


@dataclass(frozen=True, slots=True)
class StreamDone:
    """Last event. `answer.text` is the validated text: the client replaces what it streamed."""

    answer: Answer


StreamEvent = StreamMeta | StreamToken | StreamDone

MAX_CONDENSED_CHARS = 1000


class AnswerQuestion:
    def __init__(
        self,
        *,
        search: ChunkSearch,
        embedder: QueryEmbedder,
        reranker: Reranker,
        llm: LLMProvider,
        params: RetrievalParams,
    ) -> None:
        self._search = search
        self._embedder = embedder
        self._reranker = reranker
        self._llm = llm
        self._params = params

    async def retrieve(
        self,
        tenant_id: UUID,
        question: str,
        *,
        document_ids: Sequence[UUID] | None = None,
        params: RetrievalParams | None = None,
        ledger: UsageLedger | None = None,
    ) -> Retrieval:
        p = params or self._params
        # Model inference is blocking CPU work; keep it off the event loop.
        query_vec = await asyncio.to_thread(self._embedder.embed_query, question)
        if ledger is not None:
            ledger.add(
                "embedding.query",
                self._embedder.model_id,
                input_tokens=await asyncio.to_thread(self._embedder.count_tokens, question),
            )

        vector_task = self._search.vector_search(
            tenant_id, query_vec, limit=p.vector_top_k, document_ids=document_ids
        )
        if p.use_keyword:
            vector, keyword = await asyncio.gather(
                vector_task,
                self._search.keyword_search(
                    tenant_id, question, limit=p.keyword_top_k, document_ids=document_ids
                ),
            )
            fused = rrf_fuse([vector, keyword], limit=p.rerank_candidates)
        else:
            vector = await vector_task
            fused = [
                ScoredChunk(c, 1.0 / (60 + i))
                for i, c in enumerate(vector[: p.rerank_candidates], 1)
            ]

        if not fused:
            return Retrieval(chunks=[], candidates_considered=0, gated_out=0)
        if not p.use_rerank:
            return Retrieval(
                chunks=fused[: p.final_top_k], candidates_considered=len(fused), gated_out=0
            )

        scores = await asyncio.to_thread(self._reranker.score, question, [f.chunk for f in fused])
        if ledger is not None:
            ledger.add("rerank", self._reranker.model_id, units=len(fused))
        ranked = sorted(
            (ScoredChunk(f.chunk, s) for f, s in zip(fused, scores, strict=True)),
            key=lambda sc: sc.score,
            reverse=True,
        )
        # The relevance gate: below the threshold means "not about this", whatever the rank.
        relevant = [sc for sc in ranked if sc.score >= p.relevance_threshold]
        return Retrieval(
            chunks=relevant[: p.final_top_k],
            candidates_considered=len(fused),
            gated_out=len(ranked) - len(relevant),
        )

    async def condense(
        self, history: Sequence[HistoryTurn], question: str, ledger: UsageLedger | None = None
    ) -> str:
        """Turn a follow-up into a standalone question. Falls back to the raw question."""
        if not history:
            return question
        try:
            result = await self._llm.generate(
                GenerationRequest(
                    system=CONDENSE_SYSTEM_PROMPT,
                    user=build_condense_prompt(history, question),
                    max_output_tokens=200,
                )
            )
        except LlmUnavailableError as exc:
            # Condensing is an optimisation: searching with the raw question is still valid.
            logger.warning("condense_failed", reason=str(exc))
            return question
        if ledger is not None:
            ledger.add(
                "llm.condense",
                result.model,
                input_tokens=result.input_tokens,
                output_tokens=result.output_tokens,
            )
        condensed = " ".join(result.text.split())
        if not condensed or len(condensed) > MAX_CONDENSED_CHARS:
            return question
        return condensed

    async def answer_stream(
        self,
        tenant_id: UUID,
        question: str,
        *,
        history: Sequence[HistoryTurn] = (),
        document_ids: Sequence[UUID] | None = None,
        ledger: UsageLedger | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Same pipeline as `answer`, but tokens are yielded as the model produces them.

        Streamed text is provisional: citations can only be validated once the answer is
        complete, so the final StreamDone carries the cleaned text and the client swaps it in.
        Raises LlmUnavailableError, possibly mid-stream; the caller turns it into an error event.
        """
        search_query = await self.condense(history, question, ledger)
        yield StreamMeta(search_query, condensed=search_query != question)

        retrieval = await self.retrieve(
            tenant_id, search_query, document_ids=document_ids, ledger=ledger
        )
        if not retrieval.chunks:
            yield StreamDone(_not_found())  # no LLM call
            return

        prompt = build_answer_prompt(
            search_query,
            [sc.chunk for sc in retrieval.chunks],
            max_context_chars=self._params.max_context_chars,
        )
        request = GenerationRequest(
            system=prompt.system,
            user=prompt.user,
            max_output_tokens=self._params.max_output_tokens,
        )
        parts: list[str] = []
        input_tokens: int | None = None
        output_tokens: int | None = None
        held = ""  # leading text withheld while it could still turn out to be the sentinel
        releasing = False
        async for chunk in self._llm.stream(request):
            if chunk.text:
                parts.append(chunk.text)
                if releasing:
                    yield StreamToken(chunk.text)
                else:
                    held += chunk.text
                    probe = held.lstrip()
                    if INSUFFICIENT_CONTEXT.startswith(probe) or INSUFFICIENT_CONTEXT in probe:
                        continue  # maybe (or surely) the "not found" sentinel: never show it
                    releasing = True
                    yield StreamToken(held)
            if chunk.input_tokens is not None:
                input_tokens = chunk.input_tokens
            if chunk.output_tokens is not None:
                output_tokens = chunk.output_tokens

        usage = Usage(self._llm.model, input_tokens, output_tokens)
        if ledger is not None:
            ledger.add(
                "llm.generate",
                usage.model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
            )
        yield StreamDone(self._finalise("".join(parts), prompt.included, retrieval, usage))

    def _finalise(
        self,
        text: str,
        included: list[RetrievedChunk],
        retrieval: Retrieval,
        usage: Usage,
    ) -> Answer:
        if INSUFFICIENT_CONTEXT in text:
            return _not_found(usage)
        check = validate_citations(text, len(included))
        if not check.cited:
            logger.info("answer_rejected_no_valid_citation", removed_markers=check.removed)
            return _not_found(usage)
        score_by_id = {sc.chunk.chunk_id: sc.score for sc in retrieval.chunks}
        citations = [
            Citation(n, included[n - 1], score_by_id[included[n - 1].chunk_id]) for n in check.cited
        ]
        return Answer("answered", check.text, citations, PROMPT_VERSION, usage)

    async def answer(
        self,
        tenant_id: UUID,
        question: str,
        *,
        document_ids: Sequence[UUID] | None = None,
        ledger: UsageLedger | None = None,
    ) -> Answer:
        retrieval = await self.retrieve(
            tenant_id, question, document_ids=document_ids, ledger=ledger
        )
        if not retrieval.chunks:
            # Nothing relevant: say so WITHOUT calling the LLM (saves quota, can't hallucinate).
            return _not_found()

        prompt = build_answer_prompt(
            question,
            [sc.chunk for sc in retrieval.chunks],
            max_context_chars=self._params.max_context_chars,
        )
        result = await self._llm.generate(
            GenerationRequest(
                system=prompt.system,
                user=prompt.user,
                max_output_tokens=self._params.max_output_tokens,
            )
        )
        usage = Usage(result.model, result.input_tokens, result.output_tokens)
        if ledger is not None:
            ledger.add(
                "llm.generate",
                result.model,
                input_tokens=result.input_tokens,
                output_tokens=result.output_tokens,
            )

        if INSUFFICIENT_CONTEXT in result.text:
            return _not_found(usage)
        check = validate_citations(result.text, len(prompt.included))
        if not check.cited:
            # An answer with no valid citation is not grounded; don't present it as one.
            logger.info("answer_rejected_no_valid_citation", removed_markers=check.removed)
            return _not_found(usage)

        score_by_id = {sc.chunk.chunk_id: sc.score for sc in retrieval.chunks}
        citations = [
            Citation(n, prompt.included[n - 1], score_by_id[prompt.included[n - 1].chunk_id])
            for n in check.cited
        ]
        return Answer("answered", check.text, citations, PROMPT_VERSION, usage)


def _not_found(usage: Usage | None = None) -> Answer:
    return Answer("not_found", NOT_FOUND_MESSAGE, [], PROMPT_VERSION, usage)
