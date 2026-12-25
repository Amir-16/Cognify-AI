from types import SimpleNamespace
from typing import Any

import pytest
from google.genai import errors
from pydantic import ValidationError

from cognify_ai.adapters.gemini_provider import GeminiProvider
from cognify_ai.domain.generation import GenerationRequest, LlmUnavailableError
from tests.conftest import make_settings

REQ = GenerationRequest(system="s", user="u", max_output_tokens=100)


async def _no_sleep(_: float) -> None:
    return None


def provider(fake_generate: Any) -> GeminiProvider:
    p = GeminiProvider(api_key="k", model="m", timeout_s=1, sleep=_no_sleep)
    p._client = SimpleNamespace(
        aio=SimpleNamespace(models=SimpleNamespace(generate_content=fake_generate))
    )  # type: ignore[assignment]
    return p


async def test_success_maps_text_and_usage() -> None:
    async def ok(**kw: Any) -> Any:
        assert kw["config"].system_instruction == "s" and kw["contents"] == "u"
        return SimpleNamespace(
            text="hi [1]",
            usage_metadata=SimpleNamespace(prompt_token_count=7, candidates_token_count=3),
        )

    result = await provider(ok).generate(REQ)
    assert (result.text, result.input_tokens, result.output_tokens, result.model) == (
        "hi [1]",
        7,
        3,
        "m",
    )


async def test_provider_error_and_empty_output_become_unavailable() -> None:
    async def boom(**kw: Any) -> Any:
        raise errors.APIError(429, {"error": {"message": "quota"}})

    async def empty(**kw: Any) -> Any:
        return SimpleNamespace(text=None, usage_metadata=None)

    with pytest.raises(LlmUnavailableError, match="provider_error_429"):
        await provider(boom).generate(REQ)
    with pytest.raises(LlmUnavailableError, match="empty_response"):
        await provider(empty).generate(REQ)


async def test_transient_error_is_retried_once_then_succeeds() -> None:
    calls = 0

    async def flaky(**kw: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise errors.APIError(503, {"error": {"message": "overloaded"}})
        return SimpleNamespace(text="ok [1]", usage_metadata=None)

    assert (await provider(flaky).generate(REQ)).text == "ok [1]"
    assert calls == 2


async def test_permanent_error_is_not_retried() -> None:
    calls = 0

    async def bad_request(**kw: Any) -> Any:
        nonlocal calls
        calls += 1
        raise errors.APIError(400, {"error": {"message": "bad"}})

    with pytest.raises(LlmUnavailableError, match="provider_error_400"):
        await provider(bad_request).generate(REQ)
    assert calls == 1


async def test_retries_are_bounded() -> None:
    calls = 0

    async def always_down(**kw: Any) -> Any:
        nonlocal calls
        calls += 1
        raise errors.APIError(503, {"error": {"message": "down"}})

    with pytest.raises(LlmUnavailableError, match="provider_error_503"):
        await provider(always_down).generate(REQ)
    assert calls == 2


async def test_unexpected_exceptions_become_unavailable_not_a_500() -> None:
    async def reset(**kw: Any) -> Any:
        raise ConnectionResetError("boom with https://secret-url")

    with pytest.raises(LlmUnavailableError, match="network_error"):
        await provider(reset).generate(REQ)


def test_production_refuses_the_fake_llm_and_a_missing_secret() -> None:
    with pytest.raises(ValidationError, match="LLM_PROVIDER=fake"):
        make_settings(NODE_ENV="production", INTERNAL_JWT_SECRET="s" * 40)
    with pytest.raises(ValidationError, match="INTERNAL_JWT_SECRET"):
        make_settings(NODE_ENV="production", LLM_PROVIDER="gemini", GEMINI_API_KEY="k")


def test_gemini_requires_a_key_and_short_secrets_are_rejected() -> None:
    with pytest.raises(ValidationError, match="GEMINI_API_KEY"):
        make_settings(LLM_PROVIDER="gemini")
    with pytest.raises(ValidationError):
        make_settings(INTERNAL_JWT_SECRET="short")
