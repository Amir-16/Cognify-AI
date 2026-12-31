from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from google.genai import errors
from pydantic import ValidationError

from cognify_ai.adapters.gemini_provider import GeminiProvider
from cognify_ai.domain.generation import GenerationRequest, LlmUnavailableError
from tests.conftest import make_settings

REQ = GenerationRequest(system="s", user="u", max_output_tokens=100)


def provider(fake_generate: Any) -> GeminiProvider:
    p = GeminiProvider(api_key="k", model="m", timeout_s=1)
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

    with pytest.raises(LlmUnavailableError, match="provider_rate_limited"):
        await provider(boom).generate(REQ)
    with pytest.raises(LlmUnavailableError, match="empty_response"):
        await provider(empty).generate(REQ)


async def test_sdk_network_timeout_becomes_unavailable() -> None:
    async def slow(**kw: Any) -> Any:
        raise httpx.ReadTimeout("read timed out")

    with pytest.raises(LlmUnavailableError, match="network_error"):
        await provider(slow).generate(REQ)


def test_production_refuses_the_fake_llm_and_a_missing_secret() -> None:
    with pytest.raises(ValueError, match="LLM_PROVIDER=fake"):
        make_settings(NODE_ENV="production", INTERNAL_JWT_SECRET="s" * 40).check_ready_to_answer()
    with pytest.raises(ValueError, match="INTERNAL_JWT_SECRET"):
        make_settings(
            NODE_ENV="production", LLM_PROVIDER="gemini", GEMINI_API_KEY="k"
        ).check_ready_to_answer()


def test_the_worker_needs_no_llm_settings_in_production() -> None:
    # ai-worker shares Settings; it must start with only the infrastructure variables.
    assert make_settings(NODE_ENV="production").environment == "production"


def test_gemini_requires_a_key_and_short_secrets_are_rejected() -> None:
    with pytest.raises(ValidationError, match="GEMINI_API_KEY"):
        make_settings(LLM_PROVIDER="gemini")
    with pytest.raises(ValidationError):
        make_settings(INTERNAL_JWT_SECRET="short")
