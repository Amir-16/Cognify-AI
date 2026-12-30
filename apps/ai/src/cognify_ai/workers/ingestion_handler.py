"""Message-level logic of the ingestion worker: parse, run, report, retry, dead-letter.

Kafka itself (polling, committing) lives in ingestion_consumer.py, so everything
here is testable with fakes.

Reliability rules (guidelines §9):
  * A permanent failure (corrupt file...) is reported at once and never retried.
  * A transient failure is retried later through the retry topic, with growing delays.
  * After max attempts the message goes to the dead-letter topic AND the user is told
    the file could not be processed, so a document is never stuck "processing".
  * Reports use deterministic event ids, so re-sending them is harmless.
"""

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import structlog
from pydantic import ValidationError

from cognify_ai.application.ingest_document import IngestDocument
from cognify_ai.application.purge_document import PurgeDocument
from cognify_ai.domain.errors import (
    IngestionError,
    PermanentIngestionError,
    TransientIngestionError,
)
from cognify_ai.domain.events import (
    DocumentDeleted,
    Envelope,
    EventType,
    IngestionRequested,
    Topic,
    completed_event,
    failed_event,
    started_event,
)
from cognify_ai.domain.retry import DeadLetter, decide
from cognify_ai.ports.ingestion import EventPublisher

logger = structlog.get_logger(__name__)

ATTEMPT_HEADER = "attempt"
NOT_BEFORE_HEADER = "not-before-ms"
MAX_RETRY_DELAY_S = 600.0


class ShutdownRequestedError(Exception):
    """The worker is stopping; leave the message uncommitted so it is redelivered."""


@dataclass(frozen=True, slots=True)
class RetryPolicySettings:
    max_attempts: int
    base_delay_s: float


# Returns True when the not-before time has been reached, False if we must stop first.
Waiter = Callable[[float], Awaitable[bool]]


class IngestionMessageHandler:
    def __init__(
        self,
        *,
        ingest: IngestDocument,
        purge: PurgeDocument,
        publisher: EventPublisher,
        retry: RetryPolicySettings,
        wait: Waiter | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._ingest = ingest
        self._purge = purge
        self._publisher = publisher
        self._retry = retry
        self._wait = wait or _sleep_waiter
        self._clock = clock

    # ------------------------------------------------------------------ entry points

    async def handle_requested(self, value: bytes, headers: dict[str, str] | None = None) -> None:
        parsed = self._parse_requested(value)
        if parsed is None:
            return
        envelope, request = parsed
        attempt = _int_header(headers, ATTEMPT_HEADER, default=1)
        await self._process(envelope, request, attempt)

    async def handle_retry(self, value: bytes, headers: dict[str, str] | None = None) -> None:
        parsed = self._parse_requested(value)
        if parsed is None:
            return
        envelope, request = parsed
        not_before_ms = _int_header(headers, NOT_BEFORE_HEADER, default=0)
        delay = not_before_ms / 1000 - self._clock()
        if delay > 0 and not await self._wait(delay):
            raise ShutdownRequestedError
        await self._process(envelope, request, _int_header(headers, ATTEMPT_HEADER, default=2))

    async def handle_deleted(self, value: bytes) -> None:
        try:
            envelope = Envelope.model_validate_json(value)
            event = DocumentDeleted.model_validate(envelope.payload)
        except ValidationError:
            logger.warning("dropping_malformed_event", topic=Topic.DOCUMENT_DELETED)
            return
        try:
            await self._purge.run(envelope.tenant_id, event.document_id, event.storage_key)
        except PermanentIngestionError as exc:
            logger.warning("purge_rejected", code=exc.code, document_id=str(event.document_id))

    # ------------------------------------------------------------------ internals

    def _parse_requested(self, value: bytes) -> tuple[Envelope, IngestionRequested] | None:
        """Poison messages (unparseable) are dropped: retrying can never fix them."""
        try:
            envelope = Envelope.model_validate_json(value)
            if envelope.event_type != EventType.INGESTION_REQUESTED:
                logger.warning("dropping_unexpected_event", event_type=envelope.event_type)
                return None
            return envelope, IngestionRequested.model_validate(envelope.payload)
        except ValidationError:
            logger.warning("dropping_malformed_event", topic=Topic.INGESTION_REQUESTED)
            return None

    async def _process(self, envelope: Envelope, request: IngestionRequested, attempt: int) -> None:
        key = str(request.document_id)
        await self._publisher.publish(
            Topic.INGESTION_STARTED, key, started_event(envelope, request)
        )
        try:
            outcome = await self._ingest.run(envelope.tenant_id, request, attempt=attempt)
        except PermanentIngestionError as exc:
            logger.info("ingestion_failed_permanently", code=exc.code, document_id=key)
            await self._report_failure(envelope, request, exc)
            return
        except Exception as exc:
            await self._retry_or_dead_letter(envelope, request, attempt, exc)
            return

        if outcome.status == "completed":
            await self._publisher.publish(
                Topic.INGESTION_COMPLETED,
                key,
                completed_event(
                    envelope,
                    request,
                    chunk_count=outcome.chunk_count,
                    page_count=outcome.page_count,
                    embedding_model=outcome.embedding_model,
                    embedding_tokens=outcome.embedding_tokens,
                ),
            )

    async def _report_failure(
        self, envelope: Envelope, request: IngestionRequested, error: IngestionError
    ) -> None:
        await self._publisher.publish(
            Topic.INGESTION_FAILED,
            str(request.document_id),
            failed_event(envelope, request, code=error.code, reason=error.user_message),
        )

    async def _retry_or_dead_letter(
        self, envelope: Envelope, request: IngestionRequested, attempt: int, exc: Exception
    ) -> None:
        key = str(request.document_id)
        code = exc.code if isinstance(exc, IngestionError) else "UNEXPECTED_ERROR"
        # Log the exception type only: messages from drivers can quote queries or content.
        logger.warning(
            "ingestion_attempt_failed",
            document_id=key,
            attempt=attempt,
            code=code,
            error_type=type(exc).__name__,
        )
        decision = decide(
            attempt,
            max_attempts=self._retry.max_attempts,
            base_delay_s=self._retry.base_delay_s,
            max_delay_s=MAX_RETRY_DELAY_S,
        )
        if isinstance(decision, DeadLetter):
            dead_letter: dict[str, Any] = {
                "original": envelope.model_dump(mode="json", by_alias=True),
                "error": {"code": code, "type": type(exc).__name__},
                "attempts": attempt,
                "failedAt": datetime.now(UTC).isoformat(),
            }
            await self._publisher.publish(Topic.INGESTION_DLQ, key, dead_letter)
            await self._report_failure(envelope, request, TransientIngestionError())
            logger.error("ingestion_dead_lettered", document_id=key, attempts=attempt)
            return

        not_before_ms = int((self._clock() + decision.delay_s) * 1000)
        await self._publisher.publish(
            Topic.INGESTION_RETRY,
            key,
            envelope,
            headers={
                ATTEMPT_HEADER: str(decision.next_attempt),
                NOT_BEFORE_HEADER: str(not_before_ms),
            },
        )


def _int_header(headers: dict[str, str] | None, name: str, *, default: int) -> int:
    try:
        return int((headers or {}).get(name, default))
    except ValueError:
        return default


async def _sleep_waiter(seconds: float) -> bool:
    await asyncio.sleep(seconds)
    return True
