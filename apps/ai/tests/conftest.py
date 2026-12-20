import pytest

from cognify_ai.config import Settings

BASE_ENV = {
    "DATABASE_URL": "postgresql://cog_app:secret@localhost:5432/cognify",
    "REDIS_URL": "redis://:secret@localhost:6379/0",
    "KAFKA_BROKERS": "localhost:9092",
    "S3_ENDPOINT": "http://localhost:9000",
    "S3_BUCKET": "cognify-documents",
    "S3_ACCESS_KEY_ID": "key",
    "S3_SECRET_ACCESS_KEY": "secret",
    "S3_FORCE_PATH_STYLE": "true",
}


def make_settings(**overrides: str) -> Settings:
    """Build settings from an explicit dict, ignoring the developer's .env file."""
    env = {**BASE_ENV, **overrides}
    # model_validate skips the environment and .env sources entirely.
    # Field names are lower-case; NODE_ENV is an alias and keeps its own name.
    return Settings.model_validate({k if k == "NODE_ENV" else k.lower(): v for k, v in env.items()})


@pytest.fixture
def settings() -> Settings:
    return make_settings()
