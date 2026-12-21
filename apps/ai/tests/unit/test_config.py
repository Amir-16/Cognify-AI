import pytest
from pydantic import ValidationError

from cognify_ai.config import Settings
from tests.conftest import BASE_ENV, make_settings


def test_parses_valid_settings_and_defaults() -> None:
    settings = make_settings(KAFKA_BROKERS="kafka:19092, localhost:9092")

    assert settings.kafka_brokers == ["kafka:19092", "localhost:9092"]
    assert settings.s3_force_path_style is True
    assert settings.environment == "development"
    assert settings.health_check_timeout_s == 2.0


def test_uses_async_psycopg_driver() -> None:
    assert make_settings().sqlalchemy_database_url.startswith("postgresql+psycopg://")


@pytest.mark.parametrize(
    ("given", "expected"), [("info", "INFO"), ("warn", "WARNING"), ("fatal", "CRITICAL")]
)
def test_accepts_pino_style_log_levels(given: str, expected: str) -> None:
    assert make_settings(LOG_LEVEL=given).log_level == expected


def test_empty_optional_values_mean_unset() -> None:
    settings = make_settings(S3_ENDPOINT="", S3_ACCESS_KEY_ID="", S3_SECRET_ACCESS_KEY="")

    assert settings.s3_endpoint is None
    assert settings.s3_access_key_id is None


def test_secrets_are_masked_in_repr() -> None:
    assert "secret" not in repr(make_settings().s3_secret_access_key)


def test_reads_real_environment_variables(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in BASE_ENV.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("NODE_ENV", "production")
    monkeypatch.setenv("LLM_PROVIDER", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("INTERNAL_JWT_SECRET", "j" * 40)

    settings = Settings(_env_file=None)

    assert settings.environment == "production"
    assert settings.json_logs is True


def test_missing_required_values_fail_fast(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in BASE_ENV:
        monkeypatch.delenv(key, raising=False)

    with pytest.raises(ValidationError) as info:
        Settings(_env_file=None)

    missing = {str(error["loc"][0]) for error in info.value.errors()}
    assert {"database_url", "redis_url", "kafka_brokers", "s3_bucket"} <= missing
