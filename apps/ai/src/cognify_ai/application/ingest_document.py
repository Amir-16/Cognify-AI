"""The ingestion use case: fetch -> verify -> extract -> clean -> chunk -> embed -> store.

Depends only on ports, so it runs in tests with fakes and in production with
S3, Postgres and a real embedding model.
"""

import asyncio
import hashlib
from dataclasses import dataclass
from uuid import UUID

import structlog

from cognify_ai.domain.chunking import chunk_blocks
from cognify_ai.domain.errors import PermanentIngestionError, TransientIngestionError
from cognify_ai.domain.events import IngestionRequested
from cognify_ai.domain.file_types import verify_signature
from cognify_ai.domain.models import IngestionLimits
from cognify_ai.ports.ingestion import (
    Embedder,
    Extractor,
    IngestionRepository,
    ObjectNotFoundError,
    ObjectStore,
)

logger = structlog.get_logger(__name__)


@dataclass(frozen=True, slots=True)
class IngestionSettings:
    limits: IngestionLimits
    max_upload_bytes: int
    chunk_target_tokens: int
    chunk_overlap_ratio: float
    embedding_batch_size: int
    parse_timeout_s: float


@dataclass(frozen=True, slots=True)
class IngestionOutcome:
    """What to report to the API."""

    status: str  # "completed" | "skipped"
    chunk_count: int = 0
    page_count: int | None = None
    embedding_model: str = ""
    embedding_tokens: int = 0  # tokens embedded, counted locally, for usage metering


class IngestDocument:
    def __init__(
        self,
        *,
        repository: IngestionRepository,
        store: ObjectStore,
        extractor: Extractor,
        embedder: Embedder,
        settings: IngestionSettings,
    ) -> None:
        self._repo = repository
        self._store = store
        self._extract = extractor
        self._embedder = embedder
        self._settings = settings

    async def run(
        self,
        tenant_id: UUID,
        request: IngestionRequested,
        *,
        attempt: int,
    ) -> IngestionOutcome:
        """Raises PermanentIngestionError (never retry) or another error (retry later)."""
        doc_id, version = request.document_id, request.document_version
        log = logger.bind(tenant_id=str(tenant_id), document_id=str(doc_id), version=version)

        state = await self._repo.get_document_state(tenant_id, doc_id)
        if state is None or state.deleted or state.version != version:
            # Deleted, or superseded by a newer version: nothing to do, nothing to report.
            log.info("ingestion_skipped", reason="stale_or_deleted")
            return IngestionOutcome(status="skipped")

        job = await self._repo.begin_job(tenant_id, doc_id, version, attempt)
        if job.succeeded:
            # A redelivery after we finished (e.g. we crashed before announcing it).
            log.info("ingestion_already_done")
            return IngestionOutcome(
                status="completed",
                chunk_count=job.chunk_count or 0,
                page_count=job.page_count,
                embedding_model=job.embedding_model or self._embedder.model_id,
            )

        try:
            return await self._process(tenant_id, request, log)
        except PermanentIngestionError as exc:
            await self._repo.fail_job(tenant_id, doc_id, version, exc.code)
            raise

    async def _process(
        self,
        tenant_id: UUID,
        request: IngestionRequested,
        log: structlog.typing.FilteringBoundLogger,
    ) -> IngestionOutcome:
        cfg = self._settings
        if request.size_bytes > cfg.max_upload_bytes:
            raise PermanentIngestionError("FILE_TOO_LARGE", "This file is too large.")

        try:
            content = await self._store.get(request.storage_key, max_bytes=cfg.max_upload_bytes)
        except ObjectNotFoundError as exc:
            raise PermanentIngestionError(
                "UPLOAD_MISSING", "The uploaded file could not be found. Please upload it again."
            ) from exc
        except TransientIngestionError:
            raise
        except Exception as exc:
            raise TransientIngestionError("STORAGE_UNAVAILABLE") from exc

        # Never trust the declared metadata: re-check size, checksum and real file type.
        if len(content) != request.size_bytes:
            raise PermanentIngestionError(
                "SIZE_MISMATCH", "The stored file does not match what was uploaded."
            )
        if hashlib.sha256(content).hexdigest() != request.checksum_sha256:
            raise PermanentIngestionError(
                "CHECKSUM_MISMATCH", "The stored file does not match what was uploaded."
            )
        verify_signature(content, request.mime_type)

        try:
            extracted = await asyncio.wait_for(
                asyncio.to_thread(self._extract, content, request.mime_type, cfg.limits),
                timeout=cfg.parse_timeout_s,
            )
        except TimeoutError as exc:
            raise PermanentIngestionError(
                "PARSE_TIMEOUT", "This file took too long to process."
            ) from exc
        del content  # free the raw bytes before embedding

        chunks = await asyncio.to_thread(
            chunk_blocks,
            extracted.blocks,
            self._embedder.count_tokens,
            target_tokens=cfg.chunk_target_tokens,
            overlap_ratio=cfg.chunk_overlap_ratio,
        )
        if not chunks:
            raise PermanentIngestionError("NO_EXTRACTABLE_TEXT", "This file contains no text.")

        embeddings: list[list[float]] = []
        batch = cfg.embedding_batch_size
        for start in range(0, len(chunks), batch):
            texts = [c.content for c in chunks[start : start + batch]]
            embeddings.extend(await asyncio.to_thread(self._embedder.embed, texts))

        try:
            stored = await self._repo.store_chunks(
                tenant_id,
                request.document_id,
                request.document_version,
                chunks,
                embeddings,
                embedding_model=self._embedder.model_id,
                page_count=extracted.page_count,
            )
        except TransientIngestionError:
            raise
        except Exception as exc:
            raise TransientIngestionError("DATABASE_UNAVAILABLE") from exc
        if not stored:
            log.info("ingestion_skipped", reason="superseded_during_processing")
            return IngestionOutcome(status="skipped")

        log.info("ingestion_completed", chunks=len(chunks), pages=extracted.page_count)
        return IngestionOutcome(
            status="completed",
            chunk_count=len(chunks),
            page_count=extracted.page_count,
            embedding_model=self._embedder.model_id,
            embedding_tokens=sum(c.token_count for c in chunks),
        )
