"""Phase 5: the global LLM limiter and 429 handling (no Redis, no network)."""

from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any

import pytest
from google.genai import errors

from cognify_ai.adapters import rate_limited_llm
from cognify_ai.adapters.gemini_provider import GeminiProvider, retry_delay_hint
from cognify_ai.adapters.rate_limited_llm import RateLimitedLLM
from cognify_ai.domain.generation import (
    GenerationChunk,
    GenerationRequest,
    GenerationResult,
    LlmRateLimitedError,
    LlmUnavailableError,
)

REQ = GenerationRequest(system="s", user="u", max_output_tokens=10)


class ScriptedLimiter:
    """try_acquire() answers come from a script; the last entry repeats."""

    def __init__(self, *answers: float | Exception | None) -> None:
        self.answers = list(answers) or [0.0]
        self.cool_downs: list[float] = []

    async def try_acquire(self) -> float | None:
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def cool_down(self, seconds: float) -> None:
        self.cool_downs.append(seconds)

    def seconds_until_daily_reset(self) -> float:
        return 1234.0


class ScriptedLLM:
    """generate()/stream() raise or return the scripted items in order."""

    model = "scripted"

    def __init__(self, *script: Exception | str) -> None:
        self.script = list(script)
        self.calls = 0

    def _next(self) -> str:
        self.calls += 1
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        return GenerationResult(self._next(), 1, 1, self.model)

    async def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]:
        text = self._next()
        yield GenerationChunk(text=text)
        if self.script and isinstance(self.script[0], Exception):
            self._next()
        yield GenerationChunk(input_tokens=1, output_tokens=1)


@pytest.fixture(autouse=True)
def sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    recorded: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        recorded.append(seconds)

    monkeypatch.setattr(rate_limited_llm, "asyncio", SimpleNamespace(sleep=fake_sleep))
    return recorded


def limited(llm: ScriptedLLM, limiter: ScriptedLimiter, **kw: Any) -> RateLimitedLLM:
    return RateLimitedLLM(llm, limiter, max_wait_s=5.0, max_retries=2, backoff_base_s=1.0, **kw)


async def test_a_free_slot_calls_straight_through(sleeps: list[float]) -> None:
    llm = ScriptedLLM("ok")
    assert (await limited(llm, ScriptedLimiter(0.0)).generate(REQ)).text == "ok"
    assert sleeps == []


async def test_a_short_wait_is_waited_out(sleeps: list[float]) -> None:
    llm = ScriptedLLM("ok")
    assert (await limited(llm, ScriptedLimiter(1.5, 0.0)).generate(REQ)).text == "ok"
    assert sleeps == [1.5]


async def test_a_long_wait_fails_fast_without_calling_the_provider() -> None:
    llm = ScriptedLLM("never")
    with pytest.raises(LlmRateLimitedError) as err:
        await limited(llm, ScriptedLimiter(30.0)).generate(REQ)
    assert err.value.retry_after_s == 30.0
    assert llm.calls == 0


async def test_daily_budget_exhausted_reports_time_until_reset() -> None:
    with pytest.raises(LlmRateLimitedError) as err:
        await limited(ScriptedLLM("never"), ScriptedLimiter(None)).generate(REQ)
    assert (str(err.value), err.value.retry_after_s) == ("daily_limit", 1234.0)


async def test_redis_down_fails_open() -> None:
    llm = ScriptedLLM("ok")
    assert (await limited(llm, ScriptedLimiter(ConnectionError("down"))).generate(REQ)).text == "ok"


async def test_provider_429_cools_down_waits_for_the_hint_and_retries(
    sleeps: list[float],
) -> None:
    limiter = ScriptedLimiter(0.0)
    llm = ScriptedLLM(LlmRateLimitedError("provider_rate_limited", retry_after_s=2.0), "ok")
    assert (await limited(llm, limiter).generate(REQ)).text == "ok"
    assert limiter.cool_downs == [2.0]
    assert 2.0 <= sleeps[0] <= 2.5  # the hint plus a little jitter
    assert llm.calls == 2


async def test_provider_429_without_a_hint_uses_exponential_backoff(sleeps: list[float]) -> None:
    err = LlmRateLimitedError("provider_rate_limited")
    llm = ScriptedLLM(err, err, "ok")
    assert (await limited(llm, ScriptedLimiter(0.0)).generate(REQ)).text == "ok"
    assert 1.0 <= sleeps[0] <= 1.25 and 2.0 <= sleeps[1] <= 2.5


async def test_retries_are_bounded() -> None:
    err = LlmRateLimitedError("provider_rate_limited", retry_after_s=1.0)
    llm = ScriptedLLM(err, err, err, "never reached")
    with pytest.raises(LlmRateLimitedError):
        await limited(llm, ScriptedLimiter(0.0)).generate(REQ)
    assert llm.calls == 3  # first try + 2 retries


async def test_a_provider_hint_longer_than_we_will_wait_is_not_retried() -> None:
    limiter = ScriptedLimiter(0.0)
    llm = ScriptedLLM(LlmRateLimitedError("provider_rate_limited", retry_after_s=60.0), "never")
    with pytest.raises(LlmRateLimitedError) as err:
        await limited(llm, limiter).generate(REQ)
    assert llm.calls == 1 and err.value.retry_after_s == 60.0
    assert limiter.cool_downs == [60.0]  # but the whole fleet still backs off


async def test_other_provider_errors_are_not_retried() -> None:
    llm = ScriptedLLM(LlmUnavailableError("timeout"), "never")
    with pytest.raises(LlmUnavailableError, match="timeout"):
        await limited(llm, ScriptedLimiter(0.0)).generate(REQ)
    assert llm.calls == 1


async def test_stream_retries_only_before_any_text() -> None:
    llm = ScriptedLLM(LlmRateLimitedError("provider_rate_limited", retry_after_s=1.0), "hello")
    chunks = [c async for c in limited(llm, ScriptedLimiter(0.0)).stream(REQ)]
    assert "".join(c.text for c in chunks) == "hello" and llm.calls == 2


async def test_stream_never_replays_text_the_user_already_received() -> None:
    llm = ScriptedLLM(
        "partial", LlmRateLimitedError("provider_rate_limited", retry_after_s=1.0), "again"
    )
    seen: list[str] = []
    with pytest.raises(LlmRateLimitedError):
        async for chunk in limited(llm, ScriptedLimiter(0.0)).stream(REQ):
            seen.append(chunk.text)
    assert seen == ["partial"] and llm.calls == 2  # no third call that would repeat the answer


# ---- reading Google's 429 body ----


def body(delay: str) -> dict[str, Any]:
    return {
        "error": {
            "code": 429,
            "details": [
                {"@type": "type.googleapis.com/google.rpc.Help"},
                {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": delay},
            ],
        }
    }


@pytest.mark.parametrize(
    ("details", "expected"),
    [
        (body("34s"), 34.0),
        (body("0.5s"), 0.5),
        (body("999999s"), 3600.0),  # capped: never sleep for days on a hint
        (body("soon"), None),
        ({"error": {"message": "quota"}}, None),
        ("not a dict", None),
        (None, None),
    ],
)
def test_retry_delay_hint(details: object, expected: float | None) -> None:
    assert retry_delay_hint(details) == expected


async def test_gemini_adapter_turns_429_into_a_rate_limit_error_with_the_hint() -> None:
    async def boom(**kw: Any) -> Any:
        raise errors.APIError(429, body("7s"))

    provider = GeminiProvider(api_key="k", model="m", timeout_s=1)
    provider._client = SimpleNamespace(  # type: ignore[assignment]
        aio=SimpleNamespace(models=SimpleNamespace(generate_content=boom))
    )
    with pytest.raises(LlmRateLimitedError) as err:
        await provider.generate(REQ)
    assert err.value.retry_after_s == 7.0
