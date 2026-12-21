"""Builds the real ingestion worker (S3, Postgres, Kafka, embedding model) from Settings."""

import asyncio
from contextlib import AsyncExitStack

import structlog
from sqlalchemy.ext.asyncio import AsyncEngine

from cognify_ai.adapters.extractors import extract
from cognify_ai.adapters.kafka_messaging import KafkaEventPublisher
from cognify_ai.adapters.pg_ingestion_repository import PgIngestionRepository
from cognify_ai.adapters.s3_object_store import S3ObjectStore
from cognify_ai.adapters.s3_storage import create_s3_client
from cognify_ai.adapters.sentence_transformer_embedder import SentenceTransformerEmbedder
from cognify_ai.application.ingest_document import IngestDocument, IngestionSettings
from cognify_ai.application.purge_document import PurgeDocument
from cognify_ai.config import Settings
from cognify_ai.domain.models import IngestionLimits
from cognify_ai.workers.ingestion_consumer import consume, main_dispatch, retry_dispatch
from cognify_ai.workers.ingestion_handler import (
    IngestionMessageHandler,
    RetryPolicySettings,
    ShutdownRequestedError,
)

logger = structlog.get_logger(__name__)


def _stop_aware_waiter(stop: asyncio.Event):  # type: ignore[no-untyped-def]
    async def wait(seconds: float) -> bool:
        try:
            async with asyncio.timeout(seconds):
                await stop.wait()
        except TimeoutError:
            return True  # the delay elapsed: go ahead
        return False  # stop requested first

    return wait


async def run_ingestion(settings: Settings, engine: AsyncEngine, stop: asyncio.Event) -> None:
    """Runs the main consumer and the retry consumer until `stop` is set."""
    embedder = SentenceTransformerEmbedder(
        settings.embedding_model, batch_size=settings.embedding_batch_size
    )
    # Load the model once, up front, off the event loop.
    await asyncio.to_thread(embedder.load)

    async with AsyncExitStack() as stack:
        publisher = KafkaEventPublisher(settings.kafka_brokers)
        await publisher.start()
        stack.push_async_callback(publisher.stop)

        repository = PgIngestionRepository(engine)
        store = S3ObjectStore(create_s3_client(settings), settings.s3_bucket)
        ingest = IngestDocument(
            repository=repository,
            store=store,
            extractor=extract,
            embedder=embedder,
            settings=IngestionSettings(
                limits=IngestionLimits(
                    max_pdf_pages=settings.max_pdf_pages,
                    max_text_chars=settings.max_text_chars,
                    max_csv_rows=settings.max_csv_rows,
                ),
                max_upload_bytes=settings.max_upload_bytes,
                chunk_target_tokens=settings.chunk_target_tokens,
                chunk_overlap_ratio=settings.chunk_overlap_ratio,
                embedding_batch_size=settings.embedding_batch_size,
                parse_timeout_s=settings.parse_timeout_s,
            ),
        )
        handler = IngestionMessageHandler(
            ingest=ingest,
            purge=PurgeDocument(repository=repository, store=store),
            publisher=publisher,
            retry=RetryPolicySettings(
                max_attempts=settings.ingestion_max_attempts,
                base_delay_s=settings.ingestion_retry_base_s,
            ),
            wait=_stop_aware_waiter(stop),
        )
        tasks = [
            asyncio.create_task(
                consume(
                    brokers=settings.kafka_brokers,
                    group_id=settings.ingestion_consumer_group,
                    dispatch=main_dispatch(handler),
                    stop=stop,
                )
            ),
            asyncio.create_task(
                consume(
                    brokers=settings.kafka_brokers,
                    group_id=f"{settings.ingestion_consumer_group}-retry",
                    dispatch=retry_dispatch(handler),
                    stop=stop,
                    # Retry messages may sleep until their not-before time.
                    max_poll_interval_ms=900_000,
                )
            ),
        ]
        try:
            await asyncio.gather(*tasks)
        except (ShutdownRequestedError, asyncio.CancelledError):
            pass
        finally:
            stop.set()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
