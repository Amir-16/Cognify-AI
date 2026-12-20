"""Worker loop.

Phase 0: checks dependencies periodically and writes a heartbeat.
Phase 2 replaces the loop body with the Kafka ingestion consumer.
"""

import asyncio
from pathlib import Path

import structlog

from cognify_ai.adapters.kafka import KafkaHealthCheck
from cognify_ai.adapters.postgres import PostgresHealthCheck, create_engine
from cognify_ai.adapters.s3_storage import S3HealthCheck, create_s3_client
from cognify_ai.application.health import check_readiness
from cognify_ai.config import Settings
from cognify_ai.ports.health import HealthCheck
from cognify_ai.workers.heartbeat import write_heartbeat

logger = structlog.get_logger(__name__)


async def run_worker(
    settings: Settings, stop: asyncio.Event, checks: list[HealthCheck] | None = None
) -> None:
    engine = None
    if checks is None:
        engine = create_engine(settings, application_name="cognify-ai-worker")
        checks = [
            KafkaHealthCheck(settings.kafka_brokers, settings.health_check_timeout_ms),
            PostgresHealthCheck(engine),
            S3HealthCheck(create_s3_client(settings), settings.s3_bucket),
        ]

    heartbeat = Path(settings.worker_heartbeat_file)
    was_ready: bool | None = None
    logger.info("worker_started", environment=settings.environment)
    try:
        while not stop.is_set():
            report = await check_readiness(checks, settings.health_check_timeout_s)
            await asyncio.to_thread(write_heartbeat, heartbeat, ready=report.ready)
            if report.ready != was_ready:  # log transitions, not every tick
                logger.info(
                    "worker_readiness_changed",
                    ready=report.ready,
                    checks={name: result.status for name, result in report.checks.items()},
                )
                was_ready = report.ready
            try:
                async with asyncio.timeout(settings.worker_heartbeat_interval_s):
                    await stop.wait()
            except TimeoutError:
                pass
    finally:
        await asyncio.to_thread(heartbeat.unlink, missing_ok=True)
        if engine is not None:
            await engine.dispose()
        logger.info("worker_stopped")
