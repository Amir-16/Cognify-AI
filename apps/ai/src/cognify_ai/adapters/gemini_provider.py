"""LLMProvider on Google's official `google-genai` SDK (guidelines §8.4).

No vendor type leaves this file: it takes a GenerationRequest and returns a GenerationResult.
Every failure becomes LlmUnavailableError, so the rest of the app never sees SDK exceptions.
"""

import asyncio

import httpx
import structlog
from google import genai
from google.genai import errors, types

from cognify_ai.domain.generation import GenerationRequest, GenerationResult, LlmUnavailableError

logger = structlog.get_logger(__name__)


class GeminiProvider:
    def __init__(self, *, api_key: str, model: str, timeout_s: float) -> None:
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
            # Log the status only: error bodies can echo parts of the prompt (document text).
            logger.warning("llm_call_failed", status=exc.code)
            raise LlmUnavailableError(f"provider_error_{exc.code}") from exc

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
