"""Readiness use case: run every dependency check in parallel, each with a timeout."""

import asyncio
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import structlog

from cognify_ai.ports.health import HealthCheck

logger = structlog.get_logger(__name__)

CheckStatus = Literal["up", "down"]


@dataclass(frozen=True, slots=True)
class CheckResult:
    status: CheckStatus
    latency_ms: int


@dataclass(frozen=True, slots=True)
class ReadinessReport:
    status: Literal["ok", "error"]
    checks: dict[str, CheckResult]

    @property
    def ready(self) -> bool:
        return self.status == "ok"


async def _run_one(check: HealthCheck, timeout_s: float) -> tuple[str, CheckResult]:
    started = time.perf_counter()
    status: CheckStatus = "up"
    try:
        async with asyncio.timeout(timeout_s):
            await check.check()
    except Exception as exc:  # any failure, including timeout, means "down"
        status = "down"
        # Details go to logs only; the HTTP response just says up/down.
        logger.warning("readiness_check_failed", check=check.name, error=repr(exc))
    latency_ms = round((time.perf_counter() - started) * 1000)
    return check.name, CheckResult(status=status, latency_ms=latency_ms)


async def check_readiness(checks: Sequence[HealthCheck], timeout_s: float) -> ReadinessReport:
    results = await asyncio.gather(*(_run_one(check, timeout_s) for check in checks))
    all_up = all(result.status == "up" for _, result in results)
    return ReadinessReport(status="ok" if all_up else "error", checks=dict(results))
