"""FastAPI application factory for the internal `ai-api` process."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import structlog
from fastapi import FastAPI
from redis.asyncio import Redis

from cognify_ai.adapters.cross_encoder_reranker import CrossEncoderReranker
from cognify_ai.adapters.fake_providers import FakeLLM
from cognify_ai.adapters.gemini_provider import GeminiProvider
from cognify_ai.adapters.pg_chunk_search import PgChunkSearch
from cognify_ai.adapters.postgres import PostgresHealthCheck, create_engine
from cognify_ai.adapters.rate_limited_llm import RateLimitedLLM
from cognify_ai.adapters.redis_cache import RedisHealthCheck, create_redis
from cognify_ai.adapters.redis_llm_rate_limiter import RedisLlmRateLimiter
from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from cognify_ai.api.errors import register_error_handlers
from cognify_ai.api.request_context import RequestContextMiddleware
from cognify_ai.api.routers import health, internal
from cognify_ai.application.answer_question import AnswerQuestion, RetrievalParams
from cognify_ai.config import Settings
from cognify_ai.ports.retrieval import LLMProvider

logger = structlog.get_logger(__name__)


def _build_llm(settings: Settings, redis: Redis) -> LLMProvider:
    if settings.llm_provider == "gemini":
        assert settings.gemini_api_key is not None  # noqa: S101 - enforced by Settings validation
        gemini = GeminiProvider(
            api_key=settings.gemini_api_key.get_secret_value(),
            model=settings.gemini_model,
            timeout_s=settings.llm_timeout_s,
        )
        if not settings.llm_rate_limit_enabled:
            return gemini
        return RateLimitedLLM(
            gemini,
            RedisLlmRateLimiter(
                redis,
                name="gemini",
                requests_per_minute=settings.gemini_requests_per_minute,
                requests_per_day=settings.gemini_requests_per_day,
            ),
            max_wait_s=settings.llm_rate_limit_max_wait_s,
            max_retries=settings.llm_max_retries_on_429,
        )
    logger.warning("using_fake_llm", detail="LLM_PROVIDER=fake: answers are NOT real")
    return FakeLLM()


async def _preload(embedder: SentenceTransformerEmbedder, reranker: CrossEncoderReranker) -> None:
    """Load the models in the background so the first question isn't slow."""
    try:
        await asyncio.to_thread(embedder.load)
        await asyncio.to_thread(reranker.load)
        logger.info("models_loaded")
    except Exception:
        logger.exception("model_preload_failed")


def create_app(settings: Settings) -> FastAPI:
    settings.check_ready_to_answer()  # ai-api only: the worker shares Settings but never answers

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        # Clients connect lazily, so startup succeeds even if a dependency is
        # down; /health/ready reports it instead.
        engine = create_engine(settings, application_name="cognify-ai-api")
        redis = create_redis(settings)
        embedder = SentenceTransformerEmbedder(settings.embedding_model)
        reranker = CrossEncoderReranker(settings.rerank_model)
        app.state.settings = settings
        app.state.answerer = AnswerQuestion(
            search=PgChunkSearch(engine),
            embedder=embedder,
            reranker=reranker,
            llm=_build_llm(settings, redis),
            params=RetrievalParams(
                vector_top_k=settings.vector_top_k,
                keyword_top_k=settings.keyword_top_k,
                rerank_candidates=settings.rerank_candidates,
                final_top_k=settings.final_top_k,
                relevance_threshold=settings.relevance_threshold,
                max_context_chars=settings.max_context_chars,
                max_output_tokens=settings.llm_max_output_tokens,
            ),
        )
        warmup = (
            asyncio.create_task(_preload(embedder, reranker)) if settings.preload_models else None
        )
        app.state.health_checks = [PostgresHealthCheck(engine), RedisHealthCheck(redis)]
        logger.info("ai_api_started", environment=settings.environment)
        try:
            yield
        finally:
            if warmup is not None:
                warmup.cancel()
            await redis.aclose()
            await engine.dispose()
            logger.info("ai_api_stopped")

    app = FastAPI(
        title="Cognify AI - internal AI service",
        version="0.0.0",
        lifespan=lifespan,
        # Internal service: no public docs outside local development.
        docs_url="/docs" if settings.environment == "development" else None,
        redoc_url=None,
        openapi_url="/openapi.json" if settings.environment == "development" else None,
    )
    app.add_middleware(RequestContextMiddleware)
    register_error_handlers(app)
    app.include_router(health.router)
    app.include_router(internal.router)
    return app
