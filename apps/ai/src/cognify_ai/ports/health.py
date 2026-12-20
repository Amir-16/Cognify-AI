"""Port: anything the service depends on that can be checked for readiness."""

from typing import Protocol


class HealthCheck(Protocol):
    """Resolves when the dependency is usable; raises otherwise."""

    @property
    def name(self) -> str: ...

    async def check(self) -> None: ...
