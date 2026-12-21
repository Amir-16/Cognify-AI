"""Ports (interfaces) the ingestion use case depends on. Adapters implement them."""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol
from uuid import UUID

from cognify_ai.domain.events import Envelope
from cognify_ai.domain.models import Chunk, ExtractedDocument, IngestionLimits


class ObjectNotFoundError(Exception):
    """The requested object does not exist in storage."""


class ObjectStore(Protocol):
    async def get(self, key: str, *, max_bytes: int) -> bytes:
        """Read an object fully. Raises ObjectNotFoundError, or a transient error on I/O failure."""
        ...

    async def delete_prefix(self, prefix: str) -> int:
        """Delete every object under `prefix`; returns how many."""
        ...


class Embedder(Protocol):
    model_id: str
    dimension: int

    def count_tokens(self, text: str) -> int: ...

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        """Normalised embeddings, one per text. CPU-bound: call from a worker thread."""
        ...


class Extractor(Protocol):
    def __call__(
        self, content: bytes, mime_type: str, limits: IngestionLimits
    ) -> ExtractedDocument:
        """Blocking; raises PermanentIngestionError for corrupt or oversized input."""
        ...


@dataclass(frozen=True, slots=True)
class DocumentState:
    version: int
    deleted: bool


@dataclass(frozen=True, slots=True)
class JobState:
    succeeded: bool
    chunk_count: int | None = None
    page_count: int | None = None
    embedding_model: str | None = None


class IngestionRepository(Protocol):
    """All worker reads and writes in Postgres, each inside one tenant's RLS context."""

    async def get_document_state(
        self, tenant_id: UUID, document_id: UUID
    ) -> DocumentState | None: ...

    async def begin_job(
        self, tenant_id: UUID, document_id: UUID, version: int, attempt: int
    ) -> JobState:
        """Idempotent: creates the job, or resumes it, or reports it already SUCCEEDED."""
        ...

    async def store_chunks(
        self,
        tenant_id: UUID,
        document_id: UUID,
        version: int,
        chunks: Sequence[Chunk],
        embeddings: Sequence[Sequence[float]],
        *,
        embedding_model: str,
        page_count: int | None,
    ) -> bool:
        """Replace the document's chunks and mark the job SUCCEEDED, in ONE transaction.

        Returns False (and writes nothing) if the document was deleted or moved to a
        newer version in the meantime.
        """
        ...

    async def fail_job(
        self, tenant_id: UUID, document_id: UUID, version: int, code: str
    ) -> None: ...

    async def purge_document(self, tenant_id: UUID, document_id: UUID) -> int:
        """Delete the document's chunks and jobs. Returns the number of chunks removed."""
        ...


class EventPublisher(Protocol):
    async def publish(
        self,
        topic: str,
        key: str,
        value: Envelope | dict[str, object],
        headers: dict[str, str] | None = None,
    ) -> None: ...
