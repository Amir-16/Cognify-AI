"""Event contracts, mirroring apps/api/src/modules/outbox/events.ts.

Both sides are tested against the shared fixtures in packages/contracts/fixtures.
"""

import uuid
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class Topic:
    INGESTION_REQUESTED = "document.ingestion.requested.v1"
    INGESTION_RETRY = "document.ingestion.retry.v1"
    INGESTION_STARTED = "document.ingestion.started.v1"
    INGESTION_COMPLETED = "document.ingestion.completed.v1"
    INGESTION_FAILED = "document.ingestion.failed.v1"
    INGESTION_DLQ = "document.ingestion.dlq.v1"
    DOCUMENT_DELETED = "document.deleted.v1"


class EventType:
    INGESTION_REQUESTED = "document.ingestion.requested"
    INGESTION_STARTED = "document.ingestion.started"
    INGESTION_COMPLETED = "document.ingestion.completed"
    INGESTION_FAILED = "document.ingestion.failed"
    DOCUMENT_DELETED = "document.deleted"


class _Camel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)


class Envelope(_Camel):
    event_id: UUID
    event_type: str = Field(min_length=1)
    version: int = Field(ge=1)
    occurred_at: datetime
    tenant_id: UUID
    correlation_id: str = Field(min_length=1, max_length=128)
    payload: dict[str, Any]


class IngestionRequested(_Camel):
    document_id: UUID
    document_version: int = Field(ge=1)
    storage_key: str = Field(min_length=1)
    filename: str = Field(min_length=1)
    mime_type: str = Field(min_length=1)
    size_bytes: int = Field(ge=1)
    checksum_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class DocumentDeleted(_Camel):
    document_id: UUID
    storage_key: str = Field(min_length=1)


_NAMESPACE = uuid.UUID("6f1c2f0e-4b6e-4f0a-9a52-3c1d2b7a9e10")


def deterministic_event_id(kind: str, document_id: UUID, version: int) -> UUID:
    """Same (kind, document, version) -> same id, so a re-sent event is deduplicated."""
    return uuid.uuid5(_NAMESPACE, f"{kind}:{document_id}:{version}")


def _envelope(
    *,
    event_id: UUID,
    event_type: str,
    tenant_id: UUID,
    correlation_id: str,
    payload: dict[str, Any],
) -> Envelope:
    return Envelope(
        event_id=event_id,
        event_type=event_type,
        version=1,
        occurred_at=datetime.now(UTC),
        tenant_id=tenant_id,
        correlation_id=correlation_id,
        payload=payload,
    )


def started_event(source: Envelope, req: IngestionRequested) -> Envelope:
    return _envelope(
        event_id=deterministic_event_id("started", req.document_id, req.document_version),
        event_type=EventType.INGESTION_STARTED,
        tenant_id=source.tenant_id,
        correlation_id=source.correlation_id,
        payload={"documentId": str(req.document_id), "documentVersion": req.document_version},
    )


def completed_event(
    source: Envelope,
    req: IngestionRequested,
    *,
    chunk_count: int,
    page_count: int | None,
    embedding_model: str,
    embedding_tokens: int,
) -> Envelope:
    return _envelope(
        event_id=deterministic_event_id("completed", req.document_id, req.document_version),
        event_type=EventType.INGESTION_COMPLETED,
        tenant_id=source.tenant_id,
        correlation_id=source.correlation_id,
        payload={
            "documentId": str(req.document_id),
            "documentVersion": req.document_version,
            "chunkCount": chunk_count,
            "pageCount": page_count,
            "embeddingModel": embedding_model,
            "embeddingTokens": embedding_tokens,
        },
    )


def failed_event(source: Envelope, req: IngestionRequested, *, code: str, reason: str) -> Envelope:
    return _envelope(
        event_id=deterministic_event_id("failed", req.document_id, req.document_version),
        event_type=EventType.INGESTION_FAILED,
        tenant_id=source.tenant_id,
        correlation_id=source.correlation_id,
        payload={
            "documentId": str(req.document_id),
            "documentVersion": req.document_version,
            "code": code,
            "reason": reason,
        },
    )
