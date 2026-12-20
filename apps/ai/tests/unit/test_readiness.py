import asyncio

from cognify_ai.application.health import check_readiness


class FakeCheck:
    def __init__(self, name: str, *, fail: bool = False, hang: bool = False) -> None:
        self.name = name
        self._fail = fail
        self._hang = hang

    async def check(self) -> None:
        if self._hang:
            await asyncio.Event().wait()
        if self._fail:
            raise ConnectionError("refused")


async def test_ok_when_all_dependencies_are_up() -> None:
    report = await check_readiness([FakeCheck("postgres"), FakeCheck("redis")], timeout_s=0.1)

    assert report.ready
    assert report.checks["postgres"].status == "up"


async def test_error_when_one_dependency_is_down() -> None:
    report = await check_readiness(
        [FakeCheck("postgres"), FakeCheck("kafka", fail=True)], timeout_s=0.1
    )

    assert report.status == "error"
    assert report.checks["postgres"].status == "up"
    assert report.checks["kafka"].status == "down"


async def test_a_hanging_dependency_times_out_as_down() -> None:
    report = await check_readiness([FakeCheck("storage", hang=True)], timeout_s=0.05)

    assert report.checks["storage"].status == "down"
    assert report.checks["storage"].latency_ms >= 40
