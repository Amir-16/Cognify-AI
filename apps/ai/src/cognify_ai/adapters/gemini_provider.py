"""LLMProvider on Google's official `google-genai` SDK (guidelines §8.4).

No vendor type leaves this file: it takes a GenerationRequest and returns a GenerationResult.
Every failure becomes LlmUnavailableError, so the rest of the app never sees SDK exceptions.
"""

import asyncio
import re
from collections.abc import AsyncIterator

import httpx
import structlog
from google import genai
from google.genai import errors, types

from cognify_ai.domain.generation import (
    GenerationChunk,
    GenerationRequest,
    GenerationResult,
    LlmRateLimitedError,
    LlmUnavailableError,
)

logger = structlog.get_logger(__name__)

_RETRY_DELAY = re.compile(r"^(\d+(?:\.\d+)?)s$")
MAX_HINT_S = 3600.0


def retry_delay_hint(details: object) -> float | None:
    """Seconds the provider asked us to wait, from its 429 body, or None.

    Google puts it in `error.details[]` as `{"@type": ".../RetryInfo", "retryDelay": "34s"}`.
    Anything unexpected is ignored: a missing hint only means we use our own backoff.
    """
    if not isinstance(details, dict):
        return None
    error = details.get("error")
    entries = error.get("details") if isinstance(error, dict) else None
    if not isinstance(entries, list):
        return None
    for entry in entries:
        if isinstance(entry, dict) and isinstance(entry.get("retryDelay"), str):
            match = _RETRY_DELAY.match(entry["retryDelay"])
            if match:
                return min(float(match.group(1)), MAX_HINT_S)
    return None


def _api_error(exc: errors.APIError) -> LlmUnavailableError:
    """429 is not an outage: it must stay distinguishable so callers back off, not give up."""
    if exc.code == 429:
        logger.warning("llm_rate_limited_by_provider")
        return LlmRateLimitedError(
            "provider_rate_limited", retry_after_s=retry_delay_hint(exc.details)
        )
    # Log the status only: error bodies can echo parts of the prompt (document text).
    logger.warning("llm_call_failed", status=exc.code)
    return LlmUnavailableError(f"provider_error_{exc.code}")


class GeminiProvider:
    def __init__(self, *, api_key: str, model: str, timeout_s: float) -> None:
        self._model = model
        self.model = model
        self._timeout_s = timeout_s
        self._client = genai.Client(
            api_key=api_key, http_options=types.HttpOptions(timeout=int(timeout_s * 1000))
        )

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        config = types.GenerateContentConfig(
            system_instruction=request.system,
            max_output_tokens=request.max_output_tokens,
            temperature=request.temperature,
        )
        try:
            # The SDK has its own timeout; wait_for is the hard stop if it ever hangs.
            response = await asyncio.wait_for(
                self._client.aio.models.generate_content(
                    model=self._model, contents=request.user, config=config
                ),
                timeout=self._timeout_s + 5,
            )
        except TimeoutError as exc:
            raise LlmUnavailableError("timeout") from exc
        except httpx.HTTPError as exc:
            # The SDK's own timeout and connection failures surface as httpx errors, not APIError.
            logger.warning("llm_call_failed", error=type(exc).__name__)
            raise LlmUnavailableError("network_error") from exc
        except errors.APIError as exc:
            raise _api_error(exc) from exc

        text = response.text
        if not text:
            # Blocked by a safety filter, or an empty candidate.
            logger.warning("llm_empty_response")
            raise LlmUnavailableError("empty_response")
        usage = response.usage_metadata
        return GenerationResult(
            text=text,
            input_tokens=usage.prompt_token_count if usage else None,
            output_tokens=usage.candidates_token_count if usage else None,
            model=self._model,
        )

    async def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]:
        config = types.GenerateContentConfig(
            system_instruction=request.system,
            max_output_tokens=request.max_output_tokens,
            temperature=request.temperature,
        )
        usage_in: int | None = None
        usage_out: int | None = None
        produced_text = False
        try:
            async with asyncio.timeout(self._timeout_s * 4):  # whole-stream hard stop
                stream = await self._client.aio.models.generate_content_stream(
                    model=self._model, contents=request.user, config=config
                )
                async for piece in stream:
                    if piece.usage_metadata:
                        usage_in = piece.usage_metadata.prompt_token_count
                        usage_out = piece.usage_metadata.candidates_token_count
                    if piece.text:
                        produced_text = True
                        yield GenerationChunk(text=piece.text)
        except TimeoutError as exc:
            raise LlmUnavailableError("timeout") from exc
        except httpx.HTTPError as exc:
            logger.warning("llm_call_failed", error=type(exc).__name__)
            raise LlmUnavailableError("network_error") from exc
        except errors.APIError as exc:
            raise _api_error(exc) from exc
        if not produced_text:
            # Safety block or empty candidate: an error the user can retry, never "not found".
            logger.warning("llm_empty_response")
            raise LlmUnavailableError("empty_response")
        yield GenerationChunk(input_tokens=usage_in, output_tokens=usage_out)
