"""Deterministic stand-ins for local development and tests. Never used in production."""

import re
from collections.abc import AsyncIterator, Sequence

from cognify_ai.domain.generation import GenerationChunk, GenerationRequest, GenerationResult
from cognify_ai.domain.prompts import INSUFFICIENT_CONTEXT
from cognify_ai.domain.retrieval import RetrievedChunk

_WORD = re.compile(r"[a-z0-9]+")


class FakeLLM:
    """Quotes the first source and cites it. Says INSUFFICIENT_CONTEXT if there are none."""

    model = "fake-llm"

    def __init__(self) -> None:
        self.calls: list[GenerationRequest] = []

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        self.calls.append(request)
        match = re.search(r"<source id=\"1\"[^>]*>\n(.*?)\n</source>", request.user, re.DOTALL)
        text = f"{match.group(1).strip()[:300]} [1]" if match else INSUFFICIENT_CONTEXT
        return GenerationResult(
            text,
            input_tokens=len(request.user) // 4,
            output_tokens=len(text) // 4,
            model=self.model,
        )

    async def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]:
        result = await self.generate(request)
        words = result.text.split(" ")
        for i, word in enumerate(words):
            yield GenerationChunk(text=word if i == 0 else f" {word}")
        yield GenerationChunk(input_tokens=result.input_tokens, output_tokens=result.output_tokens)


class WordOverlapReranker:
    """Scores by shared words: enough to exercise the pipeline without downloading a model."""

    model_id = "word-overlap"

    def score(self, query: str, chunks: Sequence[RetrievedChunk]) -> list[float]:
        wanted = set(_WORD.findall(query.lower()))
        return [float(len(wanted & set(_WORD.findall(c.content.lower())))) - 2.0 for c in chunks]
