"""LLMProvider on Google's official `google-genai` SDK (guidelines §8.4).

No vendor type leaves this file: it takes a GenerationRequest and returns a GenerationResult.
Every failure becomes LlmUnavailableError, so the rest of the app never sees SDK exceptions.
"""

import asyncio
import random
from collections.abc import Awaitable, Callable

import structlog
from google import genai
from google.genai import errors, types

from cognify_ai.domain.generation import GenerationRequest, GenerationResult, LlmUnavailableError

logger = structlog.get_logger(__name__)

# 429 (rate limit) and 5xx (provider hiccup) usually clear within a second or two; a 400 or
# 403 never will, so those are not retried. Timeouts are not retried either: a second 30 s
# wait would outlast the NestJS API's own deadline and the user would see a 504 regardless.
_MAX_ATTEMPTS = 2
_BACKOFF_S = 0.5


def _is_transient(status: int | None) -> bool:
    return status == 429 or (status is not None and status >= 500)


class GeminiProvider:
    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        timeout_s: float,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._sleep = sleep  # injectable so tests don't really wait
        self._model = model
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
        response = None
        for attempt in range(1, _MAX_ATTEMPTS + 1):
            try:
                # The SDK has its own timeout; wait_for is the hard stop if it ever hangs.
                response = await asyncio.wait_for(
                    self._client.aio.models.generate_content(
                        model=self._model, contents=request.user, config=config
                    ),
                    timeout=self._timeout_s + 5,
                )
                break
            except TimeoutError as exc:
                raise LlmUnavailableError("timeout") from exc
            except errors.APIError as exc:
                # Log the status only: error bodies can echo parts of the prompt (document text).
                logger.warning("llm_call_failed", status=exc.code, attempt=attempt)
                if _is_transient(exc.code) and attempt < _MAX_ATTEMPTS:
                    # Exponential backoff with jitter, so retries don't arrive in lockstep.
                    await self._sleep(_BACKOFF_S * 2 ** (attempt - 1) * random.uniform(0.5, 1.5))  # noqa: S311
                    continue
                raise LlmUnavailableError(f"provider_error_{exc.code}") from exc
            except Exception as exc:
                # Connection resets, DNS failures, SDK-internal errors: none may escape as a 500.
                # Log the exception type only; messages can contain URLs or prompt text.
                logger.warning("llm_call_failed", error=type(exc).__name__, attempt=attempt)
                raise LlmUnavailableError("network_error") from exc
        assert response is not None  # noqa: S101 - the loop either breaks with a response or raises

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
