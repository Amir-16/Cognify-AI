"""PostgreSQL via SQLAlchemy Core (async, psycopg 3). Prisma owns the schema (ADR 0003)."""

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from cognify_ai.config import Settings


def create_engine(settings: Settings, *, application_name: str) -> AsyncEngine:
    return create_async_engine(
        settings.sqlalchemy_database_url,
        pool_size=5,
        max_overflow=5,
        pool_pre_ping=True,  # transparently replace connections the DB has dropped
        connect_args={
            "application_name": application_name,
            "connect_timeout": 5,
            # Kill runaway queries instead of letting them hold connections.
            "options": "-c statement_timeout=15000",
        },
    )


class PostgresHealthCheck:
    name = "postgres"

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    async def check(self) -> None:
        async with self._engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
