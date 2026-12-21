"""Kafka adapters: an idempotent producer implementing EventPublisher."""

import json

from aiokafka import AIOKafkaProducer

from cognify_ai.domain.events import Envelope


class KafkaEventPublisher:
    def __init__(self, brokers: list[str]) -> None:
        self._producer = AIOKafkaProducer(
            bootstrap_servers=brokers,
            client_id="cognify-ai-worker",
            acks="all",
            enable_idempotence=True,
            request_timeout_ms=15_000,
        )

    async def start(self) -> None:
        await self._producer.start()

    async def stop(self) -> None:
        await self._producer.stop()

    async def publish(
        self,
        topic: str,
        key: str,
        value: Envelope | dict[str, object],
        headers: dict[str, str] | None = None,
    ) -> None:
        body = (
            value.model_dump_json(by_alias=True)
            if isinstance(value, Envelope)
            else json.dumps(value, separators=(",", ":"), default=str)
        )
        await self._producer.send_and_wait(
            topic,
            key=key.encode(),
            value=body.encode(),
            headers=[(k, v.encode()) for k, v in (headers or {}).items()],
        )
