"""Internal endpoints called only by the NestJS API (guidelines §3.3, §4.1).

Every route requires the internal JWT; the tenant is taken from it, never from the body.
"""

from typing import Annotated

import structlog
from fastapi import APIRouter, Depends, HTTPException, Request

from cognify_ai.api.internal_auth import InternalCaller, require_internal_caller
from cognify_ai.api.schemas import (
    AnswerRequest,
    AnswerResponse,
    CitationResponse,
    RetrievedChunkResponse,
    RetrieveResponse,
    UsageResponse,
)
from cognify_ai.application.answer_question import Answer, AnswerQuestion
from cognify_ai.domain.generation import LlmUnavailableError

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


def _to_response(answer: Answer) -> AnswerResponse:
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
    )


@router.post("/answer", response_model=AnswerResponse, response_model_by_alias=True)
async def answer(
    request: Request, body: AnswerRequest, caller: Caller, answerer: Answerer
) -> AnswerResponse:
    question = _check_question(request, body)
    try:
        result = await answerer.answer(caller.tenant_id, question, document_ids=body.document_ids)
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
    return _to_response(result)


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
