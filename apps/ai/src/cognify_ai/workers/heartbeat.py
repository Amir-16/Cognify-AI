"""Heartbeat file shared by the worker and its Docker healthcheck.

A worker has no HTTP server, so it proves it is alive and ready by
rewriting a small file. The healthcheck reads it back.
"""

import json
import time
from pathlib import Path


def write_heartbeat(path: Path, *, ready: bool, now: float | None = None) -> None:
    payload = json.dumps({"ts": time.time() if now is None else now, "ready": ready})
    tmp = path.with_suffix(".tmp")
    tmp.write_text(payload)
    tmp.replace(path)  # atomic: the healthcheck never reads a half-written file


def is_healthy(path: Path, *, max_age_s: float, now: float | None = None) -> bool:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return False
    current = time.time() if now is None else now
    ts = data.get("ts")
    return isinstance(ts, int | float) and current - ts <= max_age_s and data.get("ready") is True
