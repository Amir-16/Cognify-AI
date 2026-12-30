"""HTTP response schemas. JSON on the wire is camelCase in every service."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from cognify_ai.application.health import ReadinessReport


class ApiModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)


class CheckResultResponse(ApiModel):
    status: Literal["up", "down"]
    latency_ms: int


class ReadinessResponse(ApiModel):
    status: Literal["ok", "error"]
    checks: dict[str, CheckResultResponse]

    @classmethod
    def from_report(cls, report: ReadinessReport) -> "ReadinessResponse":
        return cls(
            status=report.status,
            checks={
                name: CheckResultResponse(status=r.status, latency_ms=r.latency_ms)
                for name, r in report.checks.items()
            },
        )


# ---- /internal/v1/answer and /internal/v1/retrieve ----


class AnswerRequest(ApiModel):
    """`extra="forbid"`: a body that tries to smuggle in `tenantId` is rejected, not ignored."""

    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, frozen=True, extra="forbid"
    )

    question: str = Field(min_length=1, max_length=10_000)
    document_ids: list[UUID] | None = Field(default=None, max_length=50)


class CitationResponse(ApiModel):
    number: int
    chunk_id: UUID
    document_id: UUID
    filename: str
    page_number: int | None
    section_title: str | None
    snippet: str
    score: float


class UsageResponse(ApiModel):
    model: str
    input_tokens: int | None
    output_tokens: int | None


class UsageOperationResponse(ApiModel):
    """One metered operation (guidelines §8.6). NestJS turns each into a `usage_events` row."""

    kind: Literal["llm.generate", "llm.condense", "embedding.query", "rerank"]
    model: str
    input_tokens: int
    output_tokens: int
    units: int


class AnswerResponse(ApiModel):
    status: Literal["answered", "not_found"]
    answer: str
    citations: list[CitationResponse]
    prompt_version: str
    usage: UsageResponse | None
    operations: list[UsageOperationResponse] = Field(default_factory=list)


class RetrievedChunkResponse(ApiModel):
    chunk_id: UUID
    document_id: UUID
    filename: str
    page_number: int | None
    section_title: str | None
    content: str
    score: float


class RetrieveResponse(ApiModel):
    chunks: list[RetrievedChunkResponse]
    candidates_considered: int
    gated_out: int


# ---- /internal/v1/answer/stream (Phase 4) ----


class HistoryTurnRequest(ApiModel):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, frozen=True, extra="forbid"
    )

    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=4_000)


class ChatAnswerRequest(AnswerRequest):
    """NestJS sends the last few turns: ai-api keeps no conversation state (guidelines D1)."""

    history: list[HistoryTurnRequest] = Field(default_factory=list, max_length=10)
