"""Global rate limit for the LLM provider, shared by all ai-api replicas through Redis.

Gemini's free tier limits requests per minute (RPM) and per day (RPD) for the whole API key,
not per tenant, so the limiter is global. Its keys are therefore NOT prefixed with a tenant id
(they hold no tenant data). Fairness between tenants is handled in the NestJS API
(per-organization limits and quotas); this protects the provider key from all of them together.

RPM is a token bucket: it allows a short burst up to `rpm` and refills at rpm/60 per second.
The check-and-take runs as ONE Lua script, so two replicas can never both take the last token.
Redis `TIME` is used inside the script, so replicas with different clocks agree.
"""

import time
from datetime import UTC, datetime, timedelta
from typing import Any, cast

from redis.asyncio import Redis

_SCRIPT = """
local now = redis.call('TIME')
local now_ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)

local cooldown = redis.call('PTTL', KEYS[3])
if cooldown > 0 then return cooldown end

local capacity = tonumber(ARGV[1])
local refill_per_ms = capacity / 60000
local daily_limit = tonumber(ARGV[2])

if daily_limit > 0 then
  local used = tonumber(redis.call('GET', KEYS[2]) or '0')
  if used >= daily_limit then return -1 end
end

local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity
  ts = now_ms
end
tokens = math.min(capacity, tokens + (now_ms - ts) * refill_per_ms)

if tokens >= 1 then
  redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'ts', now_ms)
  redis.call('PEXPIRE', KEYS[1], 120000)
  if daily_limit > 0 then
    if redis.call('INCR', KEYS[2]) == 1 then redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3])) end
  end
  return 0
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now_ms)
redis.call('PEXPIRE', KEYS[1], 120000)
return math.ceil((1 - tokens) / refill_per_ms)
"""


class RedisLlmRateLimiter:
    def __init__(
        self, redis: Redis, *, name: str, requests_per_minute: int, requests_per_day: int
    ) -> None:
        self._redis = redis
        self._rpm = requests_per_minute
        self._rpd = requests_per_day  # 0 = no daily limit
        self._bucket_key = f"llm:{name}:bucket"
        self._cooldown_key = f"llm:{name}:cooldown"
        self._day_prefix = f"llm:{name}:day:"

    def seconds_until_daily_reset(self) -> float:
        # Google resets free-tier daily quotas at midnight Pacific time; UTC midnight is only an
        # approximation. The provider's own 429 stays the final word.
        now = datetime.now(UTC)
        tomorrow = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        return (tomorrow - now).total_seconds()

    async def try_acquire(self) -> float | None:
        day_key = self._day_prefix + time.strftime("%Y%m%d", time.gmtime())
        result = await cast(
            Any,
            self._redis.eval(
                _SCRIPT,
                3,
                self._bucket_key,
                day_key,
                self._cooldown_key,
                self._rpm,
                self._rpd,
                int(self.seconds_until_daily_reset()) + 3600,
            ),
        )
        value = int(result)
        if value < 0:
            return None
        return value / 1000

    async def cool_down(self, seconds: float) -> None:
        await self._redis.set(self._cooldown_key, "1", px=max(1, int(seconds * 1000)))
