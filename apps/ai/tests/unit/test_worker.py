import asyncio
from pathlib import Path

from cognify_ai.workers.heartbeat import is_healthy, write_heartbeat
from cognify_ai.workers.runner import run_worker
from tests.conftest import make_settings
from tests.unit.test_readiness import FakeCheck


def test_fresh_ready_heartbeat_is_healthy(tmp_path: Path) -> None:
    beat = tmp_path / "hb"
    write_heartbeat(beat, ready=True, now=1000.0)

    assert is_healthy(beat, max_age_s=30, now=1010.0)


def test_stale_or_not_ready_or_missing_heartbeat_is_unhealthy(tmp_path: Path) -> None:
    beat = tmp_path / "hb"
    assert not is_healthy(beat, max_age_s=30)  # missing

    write_heartbeat(beat, ready=True, now=1000.0)
    assert not is_healthy(beat, max_age_s=30, now=1100.0)  # stale

    write_heartbeat(beat, ready=False, now=1000.0)
    assert not is_healthy(beat, max_age_s=30, now=1001.0)  # dependencies down


async def test_worker_writes_heartbeat_and_stops_gracefully(tmp_path: Path) -> None:
    beat = tmp_path / "hb"
    settings = make_settings(WORKER_HEARTBEAT_FILE=str(beat), WORKER_HEARTBEAT_INTERVAL_S="0.05")
    stop = asyncio.Event()
    task = asyncio.create_task(run_worker(settings, stop, checks=[FakeCheck("kafka")]))

    for _ in range(50):
        if beat.exists():
            break
        await asyncio.sleep(0.01)
    assert is_healthy(beat, max_age_s=5)

    stop.set()
    await asyncio.wait_for(task, timeout=1)
    assert not beat.exists()  # cleaned up on shutdown
