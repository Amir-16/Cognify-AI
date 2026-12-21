import hashlib

import pytest

from cognify_ai.adapters.extractors import extract
from cognify_ai.application.ingest_document import IngestDocument, IngestionOutcome
from cognify_ai.application.purge_document import PurgeDocument
from cognify_ai.domain.errors import PermanentIngestionError, TransientIngestionError
from cognify_ai.domain.file_types import CSV, DOCX, PDF, TXT
from cognify_ai.ports.ingestion import DocumentState, JobState
from tests.unit.ingestion.helpers import (
    DOC,
    SETTINGS,
    TENANT,
    FakeEmbedder,
    FakeRepo,
    FakeStore,
    make_docx,
    make_pdf,
    request_for,
)


def build(
    repo: FakeRepo | None = None, store: FakeStore | None = None
) -> tuple[IngestDocument, FakeRepo, FakeStore, FakeEmbedder]:
    repo = repo or FakeRepo()
    store = store or FakeStore()
    embedder = FakeEmbedder()
    use_case = IngestDocument(
        repository=repo, store=store, extractor=extract, embedder=embedder, settings=SETTINGS
    )
    return use_case, repo, store, embedder


async def run(
    use_case: IngestDocument, store: FakeStore, content: bytes, mime: str, version: int = 1
) -> IngestionOutcome:
    _, req = request_for(content, mime, version=version)
    store.objects[req.storage_key] = content
    return await use_case.run(TENANT, req, attempt=1)


@pytest.mark.parametrize(
    ("content", "mime", "expected_pages"),
    [
        (make_pdf(["First page about apples.", "Second page about rivers."]), PDF, 2),
        (make_docx([("Heading 1", "Title"), ("Normal", "Body text of the document.")]), DOCX, None),
        (b"Plain text file with some words in it.", TXT, None),
        (b"id,name\n1,Ann\n2,Bob\n", CSV, None),
    ],
    ids=["pdf", "docx", "txt", "csv"],
)
async def test_each_supported_type_ends_with_stored_chunks(
    content: bytes, mime: str, expected_pages: int | None
) -> None:
    use_case, repo, store, embedder = build()
    outcome = await run(use_case, store, content, mime)
    assert outcome.status == "completed"
    assert outcome.chunk_count >= 1
    assert outcome.page_count == expected_pages
    assert outcome.embedding_model == "fake-model"
    ((version, chunks),) = repo.stored
    assert version == 1 and len(chunks) == outcome.chunk_count
    assert sum(embedder.batches) == len(chunks)


async def test_embeds_in_batches() -> None:
    text = "\n\n".join(f"Paragraph {i}. " + "word " * 40 for i in range(20)).encode()
    use_case, _, store, embedder = build()
    await run(use_case, store, text, TXT)
    assert len(embedder.batches) > 1
    assert max(embedder.batches) <= SETTINGS.embedding_batch_size


class TestSkippedWork:
    async def test_deleted_document_is_skipped(self) -> None:
        use_case, repo, store, _ = build(FakeRepo(state=DocumentState(1, deleted=True)))
        outcome = await run(use_case, store, b"hello", TXT)
        assert outcome.status == "skipped"
        assert repo.stored == [] and repo.begin_calls == 0

    async def test_missing_document_is_skipped(self) -> None:
        use_case, _, store, _ = build(FakeRepo(state=None))
        assert (await run(use_case, store, b"hello", TXT)).status == "skipped"

    async def test_stale_version_is_skipped(self) -> None:
        use_case, _, store, _ = build(FakeRepo(state=DocumentState(2, deleted=False)))
        assert (await run(use_case, store, b"hello", TXT, 1)).status == "skipped"

    async def test_superseded_while_processing_is_skipped(self) -> None:
        use_case, _, store, _ = build(FakeRepo(store_result=False))
        assert (await run(use_case, store, b"hello world", TXT)).status == "skipped"

    async def test_a_finished_job_is_not_redone_but_still_reported(self) -> None:
        job = JobState(succeeded=True, chunk_count=9, page_count=4, embedding_model="m")
        use_case, repo, store, embedder = build(FakeRepo(job=job))
        outcome = await run(use_case, store, b"hello", TXT)
        assert (outcome.status, outcome.chunk_count, outcome.page_count) == ("completed", 9, 4)
        assert repo.stored == [] and embedder.batches == []


class TestPermanentFailures:
    async def fails_with(
        self, content: bytes, mime: str, store: FakeStore | None = None
    ) -> tuple[str, FakeRepo]:
        use_case, repo, store, _ = build(store=store)
        with pytest.raises(PermanentIngestionError) as info:
            await run(use_case, store, content, mime)
        return info.value.code, repo

    async def test_corrupt_pdf(self) -> None:
        code, repo = await self.fails_with(b"%PDF-1.4 not a real file", PDF)
        assert code == "CORRUPT_FILE"
        assert repo.failed == ["CORRUPT_FILE"] and repo.stored == []

    async def test_executable_renamed_to_pdf(self) -> None:
        code, _ = await self.fails_with(b"MZ\x90\x00" + b"\x00" * 100, PDF)
        assert code == "FILE_TYPE_MISMATCH"

    async def test_unsupported_mime_type(self) -> None:
        code, _ = await self.fails_with(b"x", "application/zip")
        assert code == "UNSUPPORTED_TYPE"

    async def test_file_without_text(self) -> None:
        code, _ = await self.fails_with(make_pdf([""]), PDF)
        assert code == "NO_EXTRACTABLE_TEXT"

    async def test_missing_upload(self) -> None:
        use_case, _, _, _ = build()
        _, req = request_for(b"hello", TXT)
        with pytest.raises(PermanentIngestionError) as info:
            await use_case.run(TENANT, req, attempt=1)
        assert info.value.code == "UPLOAD_MISSING"

    async def test_stored_bytes_differ_from_what_was_declared(self) -> None:
        use_case, _, store, _ = build()
        _, req = request_for(b"hello world", TXT)
        store.objects[req.storage_key] = b"HELLO WORLD"  # same size, other content
        with pytest.raises(PermanentIngestionError) as info:
            await use_case.run(TENANT, req, attempt=1)
        assert info.value.code == "CHECKSUM_MISMATCH"

    async def test_wrong_size(self) -> None:
        use_case, _, store, _ = build()
        _, req = request_for(b"hello world", TXT)
        store.objects[req.storage_key] = b"hello"
        with pytest.raises(PermanentIngestionError) as info:
            await use_case.run(TENANT, req, attempt=1)
        assert info.value.code == "SIZE_MISMATCH"

    async def test_oversize_declared_file(self) -> None:
        use_case, _, _, _ = build()
        _, req = request_for(b"x" * (SETTINGS.max_upload_bytes + 1), TXT)
        with pytest.raises(PermanentIngestionError) as info:
            await use_case.run(TENANT, req, attempt=1)
        assert info.value.code == "FILE_TOO_LARGE"

    async def test_parse_timeout(self) -> None:
        import asyncio
        import dataclasses
        import time

        def slow(*_: object) -> None:
            time.sleep(0.5)

        use_case, _, store, _ = build()
        use_case._extract = slow  # type: ignore[assignment]
        use_case._settings = dataclasses.replace(SETTINGS, parse_timeout_s=0.05)
        with pytest.raises(PermanentIngestionError) as info:
            await run(use_case, store, b"hello", TXT)
        assert info.value.code == "PARSE_TIMEOUT"
        await asyncio.sleep(0.6)  # let the abandoned thread finish


class TestTransientFailures:
    async def test_storage_outage_is_retryable_and_does_not_fail_the_job(self) -> None:
        store = FakeStore()
        store.fail_with = ConnectionError("boom")
        use_case, repo, _, _ = build(store=store)
        with pytest.raises(TransientIngestionError):
            await run(use_case, store, b"hello", TXT)
        assert repo.failed == []  # a retry must still be possible

    async def test_database_failure_while_storing_is_retryable(self) -> None:
        use_case, repo, store, _ = build(FakeRepo(store_error=RuntimeError("db down")))
        with pytest.raises(TransientIngestionError):
            await run(use_case, store, b"hello", TXT)
        assert repo.failed == []


class TestPurge:
    async def test_removes_chunks_and_files_under_the_documents_prefix(self) -> None:
        repo, store = FakeRepo(), FakeStore()
        await PurgeDocument(repository=repo, store=store).run(
            TENANT, DOC, f"tenants/{TENANT}/documents/{DOC}/original"
        )
        assert repo.purged == [DOC]
        assert store.deleted_prefixes == [f"tenants/{TENANT}/documents/{DOC}/"]

    @pytest.mark.parametrize(
        "key",
        [
            "tenants/00000000-0000-7000-8000-00000000beef/documents/x/original",  # tenant
            f"tenants/{TENANT}/documents/00000000-0000-7000-8000-00000000beef/original",  # doc
            "../../etc/passwd",
            "",
        ],
    )
    async def test_refuses_keys_outside_the_prefix(self, key: str) -> None:
        repo, store = FakeRepo(), FakeStore()
        with pytest.raises(PermanentIngestionError):
            await PurgeDocument(repository=repo, store=store).run(TENANT, DOC, key)
        assert repo.purged == [] and store.deleted_prefixes == []


def test_checksum_helper_matches_sha256() -> None:
    _, req = request_for(b"abc", TXT)
    assert req.checksum_sha256 == hashlib.sha256(b"abc").hexdigest()
