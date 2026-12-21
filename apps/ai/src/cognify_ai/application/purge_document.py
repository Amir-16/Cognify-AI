"""Remove everything we hold for a deleted document: chunks, jobs and stored files."""

from uuid import UUID

import structlog

from cognify_ai.domain.errors import PermanentIngestionError
from cognify_ai.ports.ingestion import IngestionRepository, ObjectStore

logger = structlog.get_logger(__name__)


class PurgeDocument:
    def __init__(self, *, repository: IngestionRepository, store: ObjectStore) -> None:
        self._repo = repository
        self._store = store

    async def run(self, tenant_id: UUID, document_id: UUID, storage_key: str) -> None:
        """Idempotent: running it twice is harmless."""
        # Defence in depth: the event is trusted, but a bug (or forged message) must
        # never make us delete objects outside this document's own prefix.
        prefix = f"tenants/{tenant_id}/documents/{document_id}/"
        if not storage_key.startswith(prefix):
            raise PermanentIngestionError(
                "INVALID_STORAGE_KEY", "Storage key is outside the document's prefix."
            )
        chunks = await self._repo.purge_document(tenant_id, document_id)
        objects = await self._store.delete_prefix(prefix)
        logger.info(
            "document_purged",
            tenant_id=str(tenant_id),
            document_id=str(document_id),
            chunks=chunks,
            objects=objects,
        )
