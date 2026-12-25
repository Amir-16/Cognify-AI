import json

import pytest

from cognify_ai.adapters.extractors import extract
from cognify_ai.application.ingest_document import IngestDocument
from cognify_ai.application.purge_document import PurgeDocument
from cognify_ai.domain.events import Topic
from cognify_ai.domain.file_types import PDF, TXT
from cognify_ai.workers.ingestion_handler import (
    ATTEMPT_HEADER,
    NOT_BEFORE_HEADER,
    IngestionMessageHandler,
    RetryPolicySettings,
    ShutdownRequestedError,
)
from tests.unit.ingestion.helpers import (
    DOC,
    SETTINGS,
    TENANT,
    FakeEmbedder,
    FakeRepo,
    FakeStore,
    RecordingPublisher,
    request_for,
)

NOW = 1_800_000_000.0


class Rig:
    def __init__(self, *, max_attempts: int = 3, repo: FakeRepo | None = None) -> None:
        self.repo = repo or FakeRepo()
        self.store = FakeStore()
        self.publisher = RecordingPublisher()
        self.waited: list[float] = []
        self.can_wait = True

        async def wait(seconds: float) -> bool:
            self.waited.append(seconds)
            return self.can_wait

        self.handler = IngestionMessageHandler(
            ingest=IngestDocument(
                repository=self.repo,
                store=self.store,
                extractor=extract,
                embedder=FakeEmbedder(),
                settings=SETTINGS,
            ),
            purge=PurgeDocument(repository=self.repo, store=self.store),
            publisher=self.publisher,
            retry=RetryPolicySettings(max_attempts=max_attempts, base_delay_s=10),
            wait=wait,
            clock=lambda: NOW,
        )

    def message(self, content: bytes, mime: str = TXT, *, upload: bool = True) -> bytes:
        envelope, req = request_for(content, mime)
        if upload:
            self.store.objects[req.storage_key] = content
        return envelope.model_dump_json(by_alias=True).encode()


async def test_success_announces_started_then_completed() -> None:
    rig = Rig()
    await rig.handler.handle_requested(rig.message(b"Some text to index."))
    assert rig.publisher.topics() == [Topic.INGESTION_STARTED, Topic.INGESTION_COMPLETED]
    _, key, event, _ = rig.publisher.sent[-1]
    assert key == str(DOC)
    payload = event.payload  # type: ignore[attr-defined]
    assert payload["chunkCount"] == 1 and payload["embeddingModel"] == "fake-model"
    assert event.tenant_id == TENANT  # type: ignore[attr-defined]


async def test_a_redelivered_request_produces_identical_event_ids() -> None:
    rig = Rig()
    message = rig.message(b"Some text to index.")
    await rig.handler.handle_requested(message)
    first = [e.event_id for *_, e, _ in rig.publisher.sent]  # type: ignore[attr-defined]
    rig.publisher.sent.clear()
    await rig.handler.handle_requested(message)
    second = [e.event_id for *_, e, _ in rig.publisher.sent]  # type: ignore[attr-defined]
    assert first == second  # the API deduplicates on these


async def test_corrupt_file_fails_at_once_without_retry() -> None:
    rig = Rig()
    await rig.handler.handle_requested(rig.message(b"%PDF-1.4 garbage", PDF))
    assert rig.publisher.topics() == [Topic.INGESTION_STARTED, Topic.INGESTION_FAILED]
    failed = rig.publisher.sent[-1][2]
    assert failed.payload["code"] == "CORRUPT_FILE"  # type: ignore[attr-defined]
    assert "damaged" in failed.payload["reason"]  # type: ignore[attr-defined]


async def test_transient_failure_goes_to_the_retry_topic_with_backoff_headers() -> None:
    rig = Rig()
    rig.store.fail_with = ConnectionError("storage down")
    message = rig.message(b"hello", upload=False)
    await rig.handler.handle_requested(message)

    topic, key, value, headers = rig.publisher.sent[-1]
    assert topic == Topic.INGESTION_RETRY and key == str(DOC)
    assert headers is not None and headers[ATTEMPT_HEADER] == "2"
    assert int(headers[NOT_BEFORE_HEADER]) > NOW * 1000  # in the future
    # The original envelope is forwarded unchanged.
    assert json.loads(value.model_dump_json(by_alias=True)) == json.loads(message)  # type: ignore[attr-defined]
    assert Topic.INGESTION_FAILED not in rig.publisher.topics()  # the user is not told yet


async def test_retry_waits_until_its_not_before_time_then_processes() -> None:
    rig = Rig()
    message = rig.message(b"Some text to index.")
    not_before = str(int((NOW + 42) * 1000))
    await rig.handler.handle_retry(message, {ATTEMPT_HEADER: "2", NOT_BEFORE_HEADER: not_before})
    assert rig.waited == [pytest.approx(42)]
    assert Topic.INGESTION_COMPLETED in rig.publisher.topics()


async def test_retry_that_is_already_due_does_not_wait() -> None:
    rig = Rig()
    await rig.handler.handle_retry(
        rig.message(b"text here"), {ATTEMPT_HEADER: "2", NOT_BEFORE_HEADER: "0"}
    )
    assert rig.waited == []


async def test_shutdown_while_waiting_leaves_the_message_for_redelivery() -> None:
    rig = Rig()
    rig.can_wait = False
    not_before = str(int((NOW + 600) * 1000))
    with pytest.raises(ShutdownRequestedError):
        await rig.handler.handle_retry(
            rig.message(b"text"), {ATTEMPT_HEADER: "2", NOT_BEFORE_HEADER: not_before}
        )
    assert rig.publisher.sent == []  # nothing was processed or reported


async def test_after_the_last_attempt_the_message_is_dead_lettered_and_the_user_is_told() -> None:
    rig = Rig(max_attempts=3)
    rig.store.fail_with = ConnectionError("still down")
    message = rig.message(b"hello", upload=False)
    await rig.handler.handle_requested(message, {ATTEMPT_HEADER: "3"})

    topics = rig.publisher.topics()
    assert Topic.INGESTION_DLQ in topics and Topic.INGESTION_FAILED in topics
    assert Topic.INGESTION_RETRY not in topics
    dlq = next(v for t, _, v, _ in rig.publisher.sent if t == Topic.INGESTION_DLQ)
    assert isinstance(dlq, dict)
    assert dlq["attempts"] == 3
    assert dlq["original"] == json.loads(message)  # replayable as-is
    failed = next(v for t, _, v, _ in rig.publisher.sent if t == Topic.INGESTION_FAILED)
    assert failed.payload["code"] == "TEMPORARY_FAILURE"  # type: ignore[attr-defined]


async def test_unexpected_errors_are_retried_not_lost() -> None:
    rig = Rig(repo=FakeRepo(store_error=RuntimeError("weird")))
    await rig.handler.handle_requested(rig.message(b"hello world"))
    assert rig.publisher.topics()[-1] == Topic.INGESTION_RETRY


async def test_malformed_messages_are_dropped_not_retried() -> None:
    rig = Rig()
    await rig.handler.handle_requested(b"not json at all")
    await rig.handler.handle_requested(b'{"eventId": "x"}')
    await rig.handler.handle_retry(b"{}", {})
    await rig.handler.handle_deleted(b"nope")
    assert rig.publisher.sent == []


async def test_events_of_the_wrong_type_are_ignored() -> None:
    rig = Rig()
    envelope, _ = request_for(b"x", TXT)
    wrong = envelope.model_copy(update={"event_type": "document.deleted"})
    await rig.handler.handle_requested(wrong.model_dump_json(by_alias=True).encode())
    assert rig.publisher.sent == []


async def test_publisher_failure_propagates_so_the_message_is_redelivered() -> None:
    rig = Rig()
    rig.publisher.fail = True
    with pytest.raises(Exception, match="KAFKA_DOWN"):
        await rig.handler.handle_requested(rig.message(b"Some text."))


async def test_deleted_event_purges_chunks_and_files() -> None:
    rig = Rig()
    envelope, req = request_for(b"x", TXT)
    deleted = envelope.model_copy(
        update={
            "event_type": "document.deleted",
            "payload": {"documentId": str(DOC), "storageKey": req.storage_key},
        }
    )
    await rig.handler.handle_deleted(deleted.model_dump_json(by_alias=True).encode())
    assert rig.repo.purged == [DOC]
    assert rig.store.deleted_prefixes == [f"tenants/{TENANT}/documents/{DOC}/"]


async def test_deleted_event_with_a_foreign_key_deletes_nothing() -> None:
    rig = Rig()
    envelope, _ = request_for(b"x", TXT)
    forged = envelope.model_copy(
        update={
            "event_type": "document.deleted",
            "payload": {"documentId": str(DOC), "storageKey": "tenants/other/documents/x/original"},
        }
    )
    await rig.handler.handle_deleted(forged.model_dump_json(by_alias=True).encode())
    assert rig.repo.purged == [] and rig.store.deleted_prefixes == []
