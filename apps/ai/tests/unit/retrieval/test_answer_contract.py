"""The Python side of packages/contracts/http/answer-response.json."""

import json
from pathlib import Path

from cognify_ai.api.schemas import AnswerResponse

FIXTURE = (
    Path(__file__).resolve().parents[5] / "packages" / "contracts" / "http" / "answer-response.json"
)


def test_golden_response_matches_our_schema_and_round_trips() -> None:
    raw = json.loads(FIXTURE.read_text())
    parsed = AnswerResponse.model_validate(raw)
    assert parsed.model_dump(mode="json", by_alias=True) == raw  # exactly what we would send
