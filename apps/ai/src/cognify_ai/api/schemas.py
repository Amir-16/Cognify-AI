"""HTTP response schemas. JSON on the wire is camelCase in every service."""

from typing import Literal

from pydantic import BaseModel, ConfigDict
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
