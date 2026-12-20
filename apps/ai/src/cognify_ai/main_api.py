"""Entrypoint for `ai-api`: `uvicorn cognify_ai.main_api:app`.

Settings are validated at import time, so a misconfigured container fails
immediately with a clear error instead of on its first request.
"""

from cognify_ai.api.app import create_app
from cognify_ai.config import get_settings
from cognify_ai.observability.logging import configure_logging

settings = get_settings()
configure_logging(settings.log_level, json_logs=settings.json_logs)
app = create_app(settings)
