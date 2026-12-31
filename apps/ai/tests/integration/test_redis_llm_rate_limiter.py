"""The Lua token bucket against a real (scratch) redis-server: atomic, shared, refilling."""

import asyncio
import shutil
import socket
import subprocess
import time
from collections.abc import AsyncIterator, Iterator

import pytest
import pytest_asyncio
from redis.asyncio import Redis

from cognify_ai.adapters.redis_llm_rate_limiter import RedisLlmRateLimiter

REDIS_SERVER = shutil.which("redis-server")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(REDIS_SERVER is None, reason="redis-server not installed"),
]


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
def redis_url(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    port = _free_port()
    proc = subprocess.Popen(  # noqa: S603 - fixed local test binary
        [
            str(REDIS_SERVER),
            "--port",
            str(port),
            "--save",
            "",
            "--appendonly",
            "no",
            "--dir",
            str(tmp_path_factory.mktemp("redis")),
        ],
        stdout=subprocess.DEVNULL,
    )
    deadline = time.time() + 5
    while time.time() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            break
        except OSError:
            time.sleep(0.05)
    yield f"redis://127.0.0.1:{port}/0"
    proc.terminate()
    proc.wait(timeout=5)


@pytest_asyncio.fixture
async def redis(redis_url: str) -> AsyncIterator[Redis]:
    client = Redis.from_url(redis_url)
    await client.flushall()
    yield client
    await client.aclose()


def limiter(redis: Redis, *, rpm: int = 3, rpd: int = 0, name: str = "t") -> RedisLlmRateLimiter:
    return RedisLlmRateLimiter(redis, name=name, requests_per_minute=rpm, requests_per_day=rpd)


async def test_burst_up_to_rpm_then_a_wait_hint(redis: Redis) -> None:
    lim = limiter(redis, rpm=3)
    assert [await lim.try_acquire() for _ in range(3)] == [0.0, 0.0, 0.0]
    wait = await lim.try_acquire()
    assert wait is not None and 0 < wait <= 20.0  # 3 per minute = one token per 20 s


async def test_tokens_refill_over_time(redis: Redis) -> None:
    lim = limiter(redis, rpm=60)  # one token per second
    for _ in range(60):
        assert await lim.try_acquire() == 0.0
    assert (await lim.try_acquire() or 0) > 0
    await asyncio.sleep(1.1)
    assert await lim.try_acquire() == 0.0


async def test_concurrent_callers_never_exceed_the_bucket(redis: Redis) -> None:
    lim = limiter(redis, rpm=5)
    results = await asyncio.gather(*(lim.try_acquire() for _ in range(40)))
    assert sum(1 for r in results if r == 0.0) == 5


async def test_two_replicas_share_one_budget(redis: Redis) -> None:
    a, b = limiter(redis, rpm=4), limiter(redis, rpm=4)
    granted = [await a.try_acquire(), await b.try_acquire(), await a.try_acquire()]
    granted.append(await b.try_acquire())
    assert granted == [0.0] * 4
    assert (await a.try_acquire() or 0) > 0 and (await b.try_acquire() or 0) > 0


async def test_daily_budget_is_enforced_and_reported_as_none(redis: Redis) -> None:
    lim = limiter(redis, rpm=100, rpd=2)
    assert [await lim.try_acquire(), await lim.try_acquire()] == [0.0, 0.0]
    assert await lim.try_acquire() is None
    assert 0 < lim.seconds_until_daily_reset() <= 86_400


async def test_cool_down_blocks_everyone_until_it_expires(redis: Redis) -> None:
    lim = limiter(redis, rpm=100)
    await lim.cool_down(0.4)
    wait = await lim.try_acquire()
    assert wait is not None and 0 < wait <= 0.4
    await asyncio.sleep(0.5)
    assert await lim.try_acquire() == 0.0


async def test_limits_of_different_names_are_independent(redis: Redis) -> None:
    a, b = limiter(redis, rpm=1, name="a"), limiter(redis, rpm=1, name="b")
    assert await a.try_acquire() == 0.0
    assert (await a.try_acquire() or 0) > 0
    assert await b.try_acquire() == 0.0
