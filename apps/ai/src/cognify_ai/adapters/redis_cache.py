"""Redis client (rate limits, quotas and caching arrive in later phases)."""

from redis.asyncio import Redis

from cognify_ai.config import Settings


def create_redis(settings: Settings) -> Redis:
    return Redis.from_url(
        str(settings.redis_url),
        socket_connect_timeout=5,
        socket_timeout=5,
        health_check_interval=30,
    )


class RedisHealthCheck:
    name = "redis"

    def __init__(self, client: Redis) -> None:
        self._client = client

    async def check(self) -> None:
        await self._client.ping()
