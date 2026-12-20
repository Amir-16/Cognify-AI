"""Liveness and readiness probes.

- `/health/live`: the process is up. No dependency checks, so a database
  outage never causes healthy containers to be restarted.
- `/health/ready`: every dependency is reachable; 503 otherwise.
"""

from collections.abc import Sequence
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request, Response, status

from cognify_ai.api.schemas import ReadinessResponse
from cognify_ai.application.health import check_readiness
from cognify_ai.config import Settings
from cognify_ai.ports.health import HealthCheck

router = APIRouter(prefix="/health", tags=["health"])


def get_health_checks(request: Request) -> Sequence[HealthCheck]:
    checks: Sequence[HealthCheck] = request.app.state.health_checks
    return checks


def get_app_settings(request: Request) -> Settings:
    settings: Settings = request.app.state.settings
    return settings


@router.get("/live")
async def live() -> dict[Literal["status"], Literal["ok"]]:
    return {"status": "ok"}


@router.get(
    "/ready",
    responses={status.HTTP_503_SERVICE_UNAVAILABLE: {"model": ReadinessResponse}},
)
async def ready(
    response: Response,
    checks: Annotated[Sequence[HealthCheck], Depends(get_health_checks)],
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> ReadinessResponse:
    report = await check_readiness(checks, settings.health_check_timeout_s)
    if not report.ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return ReadinessResponse.from_report(report)
