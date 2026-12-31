"""The Python side of the shared event-contract fixtures (see packages/contracts)."""

import json
from pathlib import Path

import pytest

from cognify_ai.domain.events import (
    DocumentDeleted,
    Envelope,
    EventType,
    IngestionRequested,
    completed_event,
    deterministic_event_id,
    failed_event,
    started_event,
)
from tests.unit.ingestion.helpers import DOC, TENANT, request_for

FIXTURES = Path(__file__).resolve().parents[5] / "packages" / "contracts" / "fixtures"
FILES = sorted(FIXTURES.glob("*.json"))


def test_fixtures_exist() -> None:
    assert {f.stem for f in FILES} == {
        EventType.INGESTION_REQUESTED,
        EventType.INGESTION_STARTED,
        EventType.INGESTION_COMPLETED,
        EventType.INGESTION_FAILED,
        EventType.DOCUMENT_DELETED,
    }


@pytest.mark.parametrize("path", FILES, ids=lambda p: p.stem)
def test_fixture_parses_and_round_trips(path: Path) -> None:
    raw = json.loads(path.read_text())
    envelope = Envelope.model_validate(raw)
    assert envelope.event_type == path.stem
    if path.stem == EventType.INGESTION_REQUESTED:
        IngestionRequested.model_validate(envelope.payload)
    if path.stem == EventType.DOCUMENT_DELETED:
        DocumentDeleted.model_validate(envelope.payload)
    # What we publish must be what the API's schema expects: camelCase keys.
    dumped = json.loads(envelope.model_dump_json(by_alias=True))
    assert set(dumped) == set(raw)
    assert dumped["tenantId"] == raw["tenantId"]


def test_events_we_publish_match_the_fixture_shape() -> None:
    envelope, req = request_for(b"x", "text/plain")
    fixtures = {f.stem: json.loads(f.read_text()) for f in FILES}
    built = {
        EventType.INGESTION_STARTED: started_event(envelope, req),
        EventType.INGESTION_COMPLETED: completed_event(
            envelope, req, chunk_count=1, page_count=None, embedding_model="m", embedding_tokens=5
        ),
        EventType.INGESTION_FAILED: failed_event(envelope, req, code="X", reason="Y"),
    }
    for event_type, event in built.items():
        dumped = json.loads(event.model_dump_json(by_alias=True))
        assert dumped["eventType"] == event_type
        assert set(dumped) == set(fixtures[event_type])
        assert set(dumped["payload"]) == set(fixtures[event_type]["payload"])
        assert dumped["tenantId"] == str(TENANT)


def test_event_ids_are_deterministic_per_document_version_and_kind() -> None:
    a = deterministic_event_id("completed", DOC, 1)
    assert a == deterministic_event_id("completed", DOC, 1)
    assert a != deterministic_event_id("completed", DOC, 2)
    assert a != deterministic_event_id("failed", DOC, 1)
