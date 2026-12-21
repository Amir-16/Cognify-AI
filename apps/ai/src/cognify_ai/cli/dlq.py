"""Inspect and replay the ingestion dead-letter queue.

    python -m cognify_ai.cli.dlq inspect
    python -m cognify_ai.cli.dlq replay [--limit N] [--document-id UUID]

See docs/runbooks/dlq-replay.md. Replaying republishes the ORIGINAL request, unchanged,
to the normal requested topic. Safe to repeat: ingestion is idempotent per
(document, version) and every event the worker sends has a deterministic id.
"""

import argparse
import asyncio
import json
import sys
from typing import Any

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer

from cognify_ai.config import get_settings
from cognify_ai.domain.events import Topic

_IDLE_S = 3.0


def replay_value(dlq_value: bytes, *, document_id: str | None = None) -> tuple[str, bytes] | None:
    """Turns one DLQ record into (key, original request bytes), or None if it should be skipped."""
    try:
        record = json.loads(dlq_value)
        original = record["original"]
        doc = str(original["payload"]["documentId"])
    except (ValueError, KeyError, TypeError):
        return None
    if document_id is not None and doc != document_id:
        return None
    return doc, json.dumps(original, separators=(",", ":")).encode()


def describe(dlq_value: bytes) -> dict[str, Any]:
    """A safe one-line summary: ids, codes and counts only, never file contents or names."""
    try:
        record = json.loads(dlq_value)
        return {
            "documentId": record["original"]["payload"]["documentId"],
            "tenantId": record["original"]["tenantId"],
            "attempts": record.get("attempts"),
            "error": record.get("error"),
            "failedAt": record.get("failedAt"),
        }
    except (ValueError, KeyError, TypeError):
        return {"unreadable": True}


async def _run(args: argparse.Namespace) -> int:
    settings = get_settings()
    replaying = args.command == "replay"
    consumer = AIOKafkaConsumer(
        Topic.INGESTION_DLQ,
        bootstrap_servers=settings.kafka_brokers,
        group_id="cognify-ai-dlq-replay" if replaying else None,
        enable_auto_commit=False,
        auto_offset_reset="earliest",
    )
    producer = AIOKafkaProducer(bootstrap_servers=settings.kafka_brokers, acks="all")
    await consumer.start()
    if replaying:
        await producer.start()
    handled = 0
    try:
        while args.limit is None or handled < args.limit:
            batches = await consumer.getmany(timeout_ms=int(_IDLE_S * 1000), max_records=1)
            if not batches:
                break  # nothing new for a few seconds: the queue is drained
            for tp, messages in batches.items():
                for message in messages:
                    value = message.value or b""
                    if not replaying:
                        print(json.dumps(describe(value)))  # noqa: T201 - CLI output
                        handled += 1
                        continue
                    item = replay_value(value, document_id=args.document_id)
                    if item is not None:
                        key, original = item
                        await producer.send_and_wait(
                            Topic.INGESTION_REQUESTED, key=key.encode(), value=original
                        )
                        handled += 1
                        print(f"replayed document {key}")  # noqa: T201
                    await consumer.commit({tp: message.offset + 1})
    finally:
        await consumer.stop()
        if replaying:
            await producer.stop()
    print(f"{handled} message(s) {'replayed' if replaying else 'listed'}")  # noqa: T201
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="cognify_ai.cli.dlq", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("inspect", "replay"):
        p = sub.add_parser(name)
        p.add_argument("--limit", type=int, default=None, help="stop after N messages")
        if name == "replay":
            p.add_argument("--document-id", default=None, help="only replay this document")
    return asyncio.run(_run(parser.parse_args(argv)))


if __name__ == "__main__":
    sys.exit(main())
