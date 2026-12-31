"""Internal endpoints called only by the NestJS API (guidelines §3.3, §4.1).

Every route requires the internal JWT; the tenant is taken from it, never from the body.
"""

import json
from collections.abc import AsyncIterator
from typing import Annotated

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse

from cognify_ai.api.internal_auth import InternalCaller, require_internal_caller
from cognify_ai.api.schemas import (
    AnswerRequest,
    AnswerResponse,
    ChatAnswerRequest,
    CitationResponse,
    RetrievedChunkResponse,
    RetrieveResponse,
    UsageOperationResponse,
    UsageResponse,
)
from cognify_ai.application.answer_question import (
    Answer,
    AnswerQuestion,
    StreamDone,
    StreamMeta,
    StreamToken,
)
from cognify_ai.domain.generation import LlmRateLimitedError, LlmUnavailableError
from cognify_ai.domain.prompts import HistoryTurn
from cognify_ai.domain.usage import UsageLedger

router = APIRouter(prefix="/internal/v1", tags=["internal"])
logger = structlog.get_logger(__name__)

SNIPPET_CHARS = 400


def get_answerer(request: Request) -> AnswerQuestion:
    answerer: AnswerQuestion = request.app.state.answerer
    return answerer


Caller = Annotated[InternalCaller, Depends(require_internal_caller)]
Answerer = Annotated[AnswerQuestion, Depends(get_answerer)]


def _check_question(request: Request, body: AnswerRequest) -> str:
    question = body.question.strip()
    if not question or len(question) > request.app.state.settings.max_question_chars:
        raise HTTPException(status_code=422, detail="question: has an invalid length")
    return question


def _operations(ledger: UsageLedger) -> list[UsageOperationResponse]:
    return [
        UsageOperationResponse(
            kind=op.kind,
            model=op.model,
            input_tokens=op.input_tokens,
            output_tokens=op.output_tokens,
            units=op.units,
        )
        for op in ledger.operations
    ]


def _rate_limited(exc: LlmRateLimitedError) -> HTTPException:
    retry_after = max(1, int(exc.retry_after_s or 30))
    return HTTPException(
        status_code=429,
        detail="The language model is busy. Try again shortly.",
        headers={"Retry-After": str(retry_after)},
    )


def _to_response(answer: Answer, ledger: UsageLedger | None = None) -> AnswerResponse:
    return AnswerResponse(
        status=answer.status,
        answer=answer.text,
        citations=[
            CitationResponse(
                number=c.number,
                chunk_id=c.chunk.chunk_id,
                document_id=c.chunk.document_id,
                filename=c.chunk.filename,
                page_number=c.chunk.page_number,
                section_title=c.chunk.section_title,
                snippet=c.chunk.content[:SNIPPET_CHARS],
                score=c.score,
            )
            for c in answer.citations
        ],
        prompt_version=answer.prompt_version,
        usage=UsageResponse(
            model=answer.usage.model,
            input_tokens=answer.usage.input_tokens,
            output_tokens=answer.usage.output_tokens,
        )
        if answer.usage
        else None,
        operations=_operations(ledger) if ledger is not None else [],
    )


@router.post("/answer", response_model=AnswerResponse, response_model_by_alias=True)
async def answer(
    request: Request, body: AnswerRequest, caller: Caller, answerer: Answerer
) -> AnswerResponse:
    question = _check_question(request, body)
    ledger = UsageLedger()
    try:
        result = await answerer.answer(
            caller.tenant_id, question, document_ids=body.document_ids, ledger=ledger
        )
    except LlmRateLimitedError as exc:
        logger.warning("answer_llm_rate_limited", reason=str(exc))
        raise _rate_limited(exc) from exc
    except LlmUnavailableError as exc:
        # Log the reason code only: never the question or document text.
        logger.warning("answer_llm_unavailable", reason=str(exc))
        raise HTTPException(status_code=503, detail="The language model is unavailable.") from exc
    logger.info(
        "answer_completed",
        status=result.status,
        citations=len(result.citations),
        prompt_version=result.prompt_version,
    )
    return _to_response(result, ledger)


@router.post("/retrieve", response_model=RetrieveResponse, response_model_by_alias=True)
async def retrieve(
    request: Request, body: AnswerRequest, caller: Caller, answerer: Answerer
) -> RetrieveResponse:
    """Retrieval only (no LLM call): what would be used as context, with scores."""
    question = _check_question(request, body)
    result = await answerer.retrieve(caller.tenant_id, question, document_ids=body.document_ids)
    return RetrieveResponse(
        chunks=[
            RetrievedChunkResponse(
                chunk_id=sc.chunk.chunk_id,
                document_id=sc.chunk.document_id,
                filename=sc.chunk.filename,
                page_number=sc.chunk.page_number,
                section_title=sc.chunk.section_title,
                content=sc.chunk.content,
                score=sc.score,
            )
            for sc in result.chunks
        ],
        candidates_considered=result.candidates_considered,
        gated_out=result.gated_out,
    )


def _sse(event: str, data: object) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


@router.post("/answer/stream")
async def answer_stream(
    request: Request, body: ChatAnswerRequest, caller: Caller, answerer: Answerer
) -> StreamingResponse:
    """Server-Sent Events: meta, token*, then citations + usage + done, or no_answer, or error.

    Validation happens before the stream starts, so bad input is a normal 422, not an event.
    """
    question = _check_question(request, body)
    history = [HistoryTurn(t.role, t.content) for t in body.history]
    ledger = UsageLedger()

    def operations_event() -> str:
        """What this request consumed so far. Sent on every ending, so failed answers are metered
        too (retrieval and condense work happened even if the LLM then failed)."""
        ops = [op.model_dump(by_alias=True, mode="json") for op in _operations(ledger)]
        return _sse("operations", {"operations": ops})

    async def events() -> AsyncIterator[str]:
        try:
            async for event in answerer.answer_stream(
                caller.tenant_id,
                question,
                history=history,
                document_ids=body.document_ids,
                ledger=ledger,
            ):
                if isinstance(event, StreamMeta):
                    yield _sse(
                        "meta",
                        {"searchQuery": event.search_query, "condensed": event.condensed},
                    )
                elif isinstance(event, StreamToken):
                    yield _sse("token", {"text": event.text})
                elif isinstance(event, StreamDone):
                    final = _to_response(event.answer)
                    payload = final.model_dump(by_alias=True, mode="json")
                    if final.status == "not_found":
                        yield _sse("no_answer", {"answer": final.answer, "usage": payload["usage"]})
                    else:
                        yield _sse(
                            "citations", {"answer": final.answer, "citations": payload["citations"]}
                        )
                        yield _sse(
                            "usage",
                            {**(payload["usage"] or {}), "promptVersion": final.prompt_version},
                        )
                    yield operations_event()
                    yield _sse("done", {})
        except LlmRateLimitedError as exc:
            logger.warning("answer_stream_llm_rate_limited", reason=str(exc))
            yield operations_event()
            yield _sse(
                "error",
                {
                    "code": "llm_rate_limited",
                    "message": "The language model is busy. Please try again in a moment.",
                },
            )
        except LlmUnavailableError as exc:
            logger.warning("answer_stream_llm_unavailable", reason=str(exc))
            yield operations_event()
            yield _sse(
                "error",
                {"code": "llm_unavailable", "message": "The language model is unavailable."},
            )
        except Exception:
            # Never leak internals (or document text) into the stream.
            logger.exception("answer_stream_failed")
            yield operations_event()
            yield _sse("error", {"code": "internal", "message": "Something went wrong."})

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
