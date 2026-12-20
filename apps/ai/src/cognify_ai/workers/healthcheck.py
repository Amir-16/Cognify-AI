"""Docker healthcheck for `ai-worker`: `python -m cognify_ai.workers.healthcheck`.

Exits 0 when the heartbeat is fresh and the last readiness check passed.
"""

import os
import sys
from pathlib import Path

from cognify_ai.workers.heartbeat import is_healthy

DEFAULT_HEARTBEAT = "/tmp/cognify-ai-worker.heartbeat"  # noqa: S108 - container-local


def main() -> int:
    path = Path(os.environ.get("WORKER_HEARTBEAT_FILE", DEFAULT_HEARTBEAT))
    interval = float(os.environ.get("WORKER_HEARTBEAT_INTERVAL_S", "10"))
    # Allow a few missed beats (slow checks) before declaring the worker unhealthy.
    return 0 if is_healthy(path, max_age_s=interval * 3 + 5) else 1


if __name__ == "__main__":
    sys.exit(main())
