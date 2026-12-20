"""Kafka (aiokafka). The ingestion consumer and producers arrive in Phase 2."""

from aiokafka.admin import AIOKafkaAdminClient


class KafkaHealthCheck:
    """Opens a short-lived admin connection and fetches cluster metadata.

    A fresh client per probe avoids a long-lived one reconnecting (and logging)
    in the background while the broker is down.
    """

    name = "kafka"

    def __init__(self, brokers: list[str], timeout_ms: int) -> None:
        self._brokers = brokers
        self._timeout_ms = timeout_ms

    async def check(self) -> None:
        admin = AIOKafkaAdminClient(
            bootstrap_servers=self._brokers,
            client_id="cognify-ai-health",
            request_timeout_ms=self._timeout_ms,
        )
        await admin.start()
        try:
            await admin.describe_cluster()
        finally:
            await admin.close()
