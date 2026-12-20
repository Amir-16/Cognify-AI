"""FastAPI application factory for the internal `ai-api` process."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import structlog
from fastapi import FastAPI

from cognify_ai.adapters.postgres import PostgresHealthCheck, create_engine
from cognify_ai.adapters.redis_cache import RedisHealthCheck, create_redis
from cognify_ai.api.errors import register_error_handlers
from cognify_ai.api.request_context import RequestContextMiddleware
from cognify_ai.api.routers import health
from cognify_ai.config import Settings

logger = structlog.get_logger(__name__)


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        # Clients connect lazily, so startup succeeds even if a dependency is
        # down; /health/ready reports it instead.
        engine = create_engine(settings, application_name="cognify-ai-api")
        redis = create_redis(settings)
        app.state.settings = settings
        app.state.health_checks = [PostgresHealthCheck(engine), RedisHealthCheck(redis)]
        logger.info("ai_api_started", environment=settings.environment)
        try:
            yield
        finally:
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
    return app
