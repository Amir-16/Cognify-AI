"""Typed, validated settings. The process refuses to start if anything is invalid."""

from functools import lru_cache
from typing import Annotated, Literal, Self

from pydantic import (
    AnyHttpUrl,
    BeforeValidator,
    Field,
    PostgresDsn,
    RedisDsn,
    SecretStr,
    model_validator,
)
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

LogLevel = Literal["CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"]

# The repo shares one LOG_LEVEL with the Node services, which use pino's names.
_PINO_TO_PYTHON = {"fatal": "CRITICAL", "warn": "WARNING", "trace": "DEBUG"}


def _normalize_log_level(value: object) -> object:
    if isinstance(value, str):
        lowered = value.strip().lower()
        return _PINO_TO_PYTHON.get(lowered, lowered.upper())
    return value


def _empty_to_none(value: object) -> object:
    return None if value == "" else value


def _split_csv(value: object) -> object:
    if isinstance(value, str):
        return [item.strip() for item in value.split(",") if item.strip()]
    return value


class Settings(BaseSettings):
    """Reads environment variables (and, in local dev, the repo's root `.env`).

    Real environment variables always win over the file, so Docker and CI
    configuration take precedence. Unknown variables are ignored because the
    root `.env` is shared with the other services.
    """

    model_config = SettingsConfigDict(
        env_file="../../.env",  # relative to apps/ai, where `uv run` is invoked
        extra="ignore",
        frozen=True,
    )

    environment: Literal["development", "test", "production"] = Field(
        default="development", validation_alias="NODE_ENV"
    )
    log_level: Annotated[LogLevel, BeforeValidator(_normalize_log_level)] = "INFO"

    database_url: PostgresDsn
    redis_url: RedisDsn
    kafka_brokers: Annotated[list[str], NoDecode, BeforeValidator(_split_csv)] = Field(min_length=1)

    s3_endpoint: Annotated[AnyHttpUrl | None, BeforeValidator(_empty_to_none)] = None
    s3_region: str = "us-east-1"
    s3_bucket: str = Field(min_length=3)
    s3_access_key_id: Annotated[SecretStr | None, BeforeValidator(_empty_to_none)] = None
    s3_secret_access_key: Annotated[SecretStr | None, BeforeValidator(_empty_to_none)] = None
    s3_force_path_style: bool = False

    health_check_timeout_ms: int = Field(default=2000, gt=0)

    # ---- Ingestion (guidelines §7.4, §8.1, §9) ----
    embedding_model: str = "BAAI/bge-small-en-v1.5"
    embedding_batch_size: int = Field(default=32, ge=1, le=256)
    chunk_target_tokens: int = Field(default=400, ge=50, le=500)
    chunk_overlap_ratio: float = Field(default=0.15, ge=0, le=0.5)
    max_upload_bytes: int = Field(default=26_214_400, ge=1024)
    max_pdf_pages: int = Field(default=500, ge=1)
    max_text_chars: int = Field(default=5_000_000, ge=1000)
    max_csv_rows: int = Field(default=200_000, ge=1)
    parse_timeout_s: float = Field(default=60.0, gt=0)
    ingestion_max_attempts: int = Field(default=5, ge=1, le=20)
    ingestion_retry_base_s: float = Field(default=30.0, ge=0)
    ingestion_enabled: bool = True
    ingestion_consumer_group: str = "cognify-ai-worker"

    # ---- Retrieval & answering (guidelines §7.5, §8.2, §8.3) ----
    # Shared HMAC secret for the short-lived JWT the NestJS API sends on every call.
    internal_jwt_secret: SecretStr | None = Field(default=None, min_length=32)
    # "fake" is a deterministic stand-in for local work and tests, never for production.
    llm_provider: Literal["gemini", "fake"] = "fake"
    gemini_api_key: Annotated[SecretStr | None, BeforeValidator(_empty_to_none)] = None
    gemini_model: str = "gemini-2.5-flash"
    llm_timeout_s: float = Field(default=30.0, gt=0)
    llm_max_output_tokens: int = Field(default=1024, ge=64, le=8192)
    # ---- Provider protection (Phase 5, guidelines §8.6) ----
    # Defaults match Gemini's free tier for a Flash model at the time of writing. These limits
    # change: check Google AI Studio and set the real numbers in .env.
    llm_rate_limit_enabled: bool = True
    gemini_requests_per_minute: int = Field(default=10, ge=1, le=100_000)
    gemini_requests_per_day: int = Field(default=250, ge=0, le=10_000_000)  # 0 = no daily limit
    llm_rate_limit_max_wait_s: float = Field(default=8.0, ge=0, le=60)
    llm_max_retries_on_429: int = Field(default=2, ge=0, le=5)
    rerank_model: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    vector_top_k: int = Field(default=30, ge=1, le=200)
    keyword_top_k: int = Field(default=30, ge=1, le=200)
    rerank_candidates: int = Field(default=20, ge=1, le=100)
    final_top_k: int = Field(default=6, ge=1, le=20)
    # Cross-encoder logit a chunk must reach to count as relevant. Tuned with the eval set.
    relevance_threshold: float = Field(default=-7.0)
    max_context_chars: int = Field(default=12_000, ge=1000, le=100_000)
    preload_models: bool = False  # ai-api in Docker sets this so the first question is fast
    max_question_chars: int = Field(default=2000, ge=10, le=10_000)

    worker_heartbeat_file: str = "/tmp/cognify-ai-worker.heartbeat"  # noqa: S108 - container-local
    worker_heartbeat_interval_s: float = Field(default=10.0, gt=0)

    @model_validator(mode="after")
    def _check_answering_config(self) -> Self:
        if self.llm_provider == "gemini" and self.gemini_api_key is None:
            raise ValueError("GEMINI_API_KEY is required when LLM_PROVIDER=gemini")
        return self

    def check_ready_to_answer(self) -> None:
        """Extra rules for the `ai-api` process only. `ai-worker` shares these settings but
        never answers questions, so it must not need an LLM or the internal JWT secret."""
        if self.environment == "production":
            if self.llm_provider == "fake":
                raise ValueError("LLM_PROVIDER=fake is not allowed in production")
            if self.internal_jwt_secret is None:
                raise ValueError("INTERNAL_JWT_SECRET is required in production")

    @property
    def sqlalchemy_database_url(self) -> str:
        """SQLAlchemy URL using the async psycopg 3 driver."""
        return str(self.database_url).replace("postgresql://", "postgresql+psycopg://", 1)

    @property
    def health_check_timeout_s(self) -> float:
        return self.health_check_timeout_ms / 1000

    @property
    def json_logs(self) -> bool:
        return self.environment != "development"


@lru_cache
def get_settings() -> Settings:
    return Settings()  # required values come from the environment
