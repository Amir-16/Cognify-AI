import json

from cognify_ai.cli.dlq import describe, replay_value
from tests.unit.ingestion.helpers import DOC, TENANT, request_for


def dlq_record() -> tuple[bytes, dict[str, object]]:
    envelope, _ = request_for(b"x", "text/plain")
    original = json.loads(envelope.model_dump_json(by_alias=True))
    record = {
        "original": original,
        "error": {"code": "STORAGE_UNAVAILABLE", "type": "ConnectionError"},
        "attempts": 5,
        "failedAt": "2026-12-22T10:00:00+00:00",
    }
    return json.dumps(record).encode(), original


def test_replay_sends_back_the_original_request_unchanged() -> None:
    value, original = dlq_record()
    item = replay_value(value)
    assert item is not None
    key, body = item
    assert key == str(DOC)
    assert json.loads(body) == original


def test_replay_can_be_limited_to_one_document() -> None:
    value, _ = dlq_record()
    assert replay_value(value, document_id=str(DOC)) is not None
    assert replay_value(value, document_id="someone-else") is None


def test_unreadable_records_are_skipped() -> None:
    assert replay_value(b"not json") is None
    assert replay_value(b'{"original": {}}') is None


def test_the_summary_has_ids_and_codes_but_no_file_details() -> None:
    value, _ = dlq_record()
    summary = describe(value)
    assert summary["documentId"] == str(DOC) and summary["tenantId"] == str(TENANT)
    assert summary["attempts"] == 5
    text = json.dumps(summary)
    assert "filename" not in text and "storageKey" not in text
