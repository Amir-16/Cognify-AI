"""Kafka polling loop for the ingestion worker (thin: all logic is in the handler)."""

import asyncio
from collections.abc import Awaitable, Callable

import structlog
from aiokafka import AIOKafkaConsumer, TopicPartition

from cognify_ai.domain.events import Topic
from cognify_ai.workers.ingestion_handler import IngestionMessageHandler, ShutdownRequestedError

logger = structlog.get_logger(__name__)

_Dispatch = Callable[[bytes, dict[str, str]], Awaitable[None]]


def _headers(raw: object) -> dict[str, str]:
    return {k: v.decode("utf-8", errors="replace") for k, v in (raw or ())}  # type: ignore[attr-defined]


async def consume(
    *,
    brokers: list[str],
    group_id: str,
    dispatch: dict[str, _Dispatch],
    stop: asyncio.Event,
    max_poll_interval_ms: int = 300_000,
) -> None:
    """Process one message at a time, committing only after it has been handled.

    At-least-once: a crash between handling and committing re-delivers the message,
    which the handler's idempotency (job key, deterministic event ids) makes safe.
    """
    consumer = AIOKafkaConsumer(
        *dispatch.keys(),
        bootstrap_servers=brokers,
        group_id=group_id,
        client_id=f"cognify-ai-{group_id}",
        enable_auto_commit=False,
        auto_offset_reset="earliest",
        max_poll_interval_ms=max_poll_interval_ms,
    )
    await consumer.start()
    logger.info("consumer_started", group=group_id, topics=sorted(dispatch))
    backoff_s = 1.0
    try:
        while not stop.is_set():
            batches = await consumer.getmany(timeout_ms=1000, max_records=1)
            for tp, messages in batches.items():
                for message in messages:
                    handler = dispatch[tp.topic]
                    try:
                        await handler(message.value or b"", _headers(message.headers))
                    except ShutdownRequestedError:
                        return
                    except Exception:
                        # Infrastructure trouble (e.g. Kafka producer down): go back to this
                        # message and try again after a pause. Nothing is lost or skipped.
                        logger.exception(
                            "message_handling_failed", topic=tp.topic, offset=message.offset
                        )
                        consumer.seek(TopicPartition(tp.topic, tp.partition), message.offset)
                        await _sleep_or_stop(stop, backoff_s)
                        backoff_s = min(backoff_s * 2, 30.0)
                        break
                    backoff_s = 1.0
                    await consumer.commit({tp: message.offset + 1})
    finally:
        await consumer.stop()
        logger.info("consumer_stopped", group=group_id)


async def _sleep_or_stop(stop: asyncio.Event, seconds: float) -> None:
    try:
        async with asyncio.timeout(seconds):
            await stop.wait()
    except TimeoutError:
        pass


def main_dispatch(handler: IngestionMessageHandler) -> dict[str, _Dispatch]:
    return {
        Topic.INGESTION_REQUESTED: handler.handle_requested,
        Topic.DOCUMENT_DELETED: lambda value, _headers: handler.handle_deleted(value),
    }


def retry_dispatch(handler: IngestionMessageHandler) -> dict[str, _Dispatch]:
    return {Topic.INGESTION_RETRY: handler.handle_retry}
