"""Entrypoint for `ai-worker`: `python -m cognify_ai.main_worker`."""

import asyncio
import signal

from cognify_ai.config import get_settings
from cognify_ai.observability.logging import configure_logging
from cognify_ai.workers.runner import run_worker


async def _main() -> None:
    settings = get_settings()
    configure_logging(settings.log_level, json_logs=settings.json_logs)

    # Graceful shutdown: finish the current iteration, then exit on SIGTERM/SIGINT.
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)

    await run_worker(settings, stop)


def main() -> None:
    asyncio.run(_main())


if __name__ == "__main__":
    main()
