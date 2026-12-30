"""Wraps any LLMProvider with the global rate limit and 429 handling (guidelines §8.6).

Why a wrapper (decorator) and not code inside GeminiProvider: the limit and the retry policy
are about protecting a shared quota, not about talking to Gemini. Any provider can use them,
and the Gemini adapter stays a thin translation layer.

Behaviour, in order:
1. Before each call, take a slot from the shared limiter. If a slot frees up soon, wait for it
   (a user would rather wait 2 s than get an error); if it would take longer than
   `max_wait_s`, fail fast with LlmRateLimitedError so the UI can say "busy, try again".
2. If the provider still answers 429, put the whole fleet in a cool-down for the provider's
   `retryDelay` hint (so replicas stop hammering it) and retry up to `max_retries` times,
   with jitter, but only when the wait is short enough to be worth it.
3. A stream is retried only if it has not produced any text yet: replaying a half-sent
   answer would duplicate text for the user.
If Redis is down the limiter fails OPEN (logged): the provider's own 429 is the safety net.
"""

import asyncio
import random
from collections.abc import AsyncIterator

import structlog

from cognify_ai.domain.generation import (
    GenerationChunk,
    GenerationRequest,
    GenerationResult,
    LlmRateLimitedError,
)
from cognify_ai.ports.retrieval import LLMProvider, LlmRateLimiter

logger = structlog.get_logger(__name__)


class RateLimitedLLM:
    def __init__(
        self,
        inner: LLMProvider,
        limiter: LlmRateLimiter,
        *,
        max_wait_s: float = 8.0,
        max_retries: int = 2,
        backoff_base_s: float = 2.0,
    ) -> None:
        self._inner = inner
        self._limiter = limiter
        self._max_wait_s = max_wait_s
        self._max_retries = max_retries
        self._backoff_base_s = backoff_base_s
        self.model = inner.model

    async def _admit(self) -> None:
        waited = 0.0
        while True:
            try:
                wait = await self._limiter.try_acquire()
            except Exception as exc:  # Redis unreachable: availability first
                logger.warning("llm_limiter_unavailable", error=type(exc).__name__)
                return
            if wait == 0.0:
                return
            if wait is None:
                raise LlmRateLimitedError(
                    "daily_limit", retry_after_s=self._limiter.seconds_until_daily_reset()
                )
            if waited + wait > self._max_wait_s:
                raise LlmRateLimitedError("rate_limited", retry_after_s=wait)
            await asyncio.sleep(wait)
            waited += wait

    async def _after_provider_429(self, exc: LlmRateLimitedError, attempt: int) -> None:
        """Cool the fleet down, then sleep before the retry. Raises when retrying is pointless."""
        hint = exc.retry_after_s
        delay = hint if hint is not None else self._backoff_base_s * (2**attempt)
        try:
            await self._limiter.cool_down(delay)
        except Exception as cool_exc:
            logger.warning("llm_limiter_unavailable", error=type(cool_exc).__name__)
        if attempt >= self._max_retries or delay > self._max_wait_s:
            raise LlmRateLimitedError("rate_limited", retry_after_s=delay) from exc
        logger.info("llm_retry_after_429", attempt=attempt + 1, delay_s=round(delay, 2))
        await asyncio.sleep(delay + random.uniform(0, 0.25 * delay))  # noqa: S311 - jitter, not crypto

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        attempt = 0
        while True:
            await self._admit()
            try:
                return await self._inner.generate(request)
            except LlmRateLimitedError as exc:
                await self._after_provider_429(exc, attempt)
                attempt += 1

    async def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]:
        attempt = 0
        while True:
            await self._admit()
            started = False
            try:
                async for chunk in self._inner.stream(request):
                    started = started or bool(chunk.text)
                    yield chunk
                return
            except LlmRateLimitedError as exc:
                if started:
                    raise  # text already reached the user: never replay it
                await self._after_provider_429(exc, attempt)
                attempt += 1
