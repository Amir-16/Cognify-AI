"""Test doubles and file builders shared by the ingestion tests."""

import hashlib
import io
import zipfile
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import UUID, uuid4

from docx import Document

from cognify_ai.application.ingest_document import IngestionSettings
from cognify_ai.domain.chunking import TokenCounter
from cognify_ai.domain.errors import TransientIngestionError
from cognify_ai.domain.events import Envelope, IngestionRequested
from cognify_ai.domain.models import Chunk, IngestionLimits
from cognify_ai.ports.ingestion import DocumentState, JobState, ObjectNotFoundError

TENANT = UUID("0192a000-0000-7000-8000-000000000001")
DOC = UUID("0192a000-0000-7000-8000-0000000000d1")

LIMITS = IngestionLimits(max_pdf_pages=50, max_text_chars=200_000, max_csv_rows=100)
SETTINGS = IngestionSettings(
    limits=LIMITS,
    max_upload_bytes=1_000_000,
    chunk_target_tokens=60,
    chunk_overlap_ratio=0.15,
    embedding_batch_size=4,
    parse_timeout_s=5,
)


def words(text: str) -> int:
    """A stand-in tokenizer: one token per whitespace-separated word."""
    return len(text.split())


WORD_COUNTER: TokenCounter = words


class FakeEmbedder:
    model_id = "fake-model"
    dimension = 4

    def __init__(self) -> None:
        self.batches: list[int] = []

    def count_tokens(self, text: str) -> int:
        return words(text)

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        self.batches.append(len(texts))
        return [[float(len(t)), 0.0, 0.0, 1.0] for t in texts]


class FakeStore:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.deleted_prefixes: list[str] = []
        self.fail_with: Exception | None = None

    async def get(self, key: str, *, max_bytes: int) -> bytes:
        if self.fail_with is not None:
            raise self.fail_with
        if key not in self.objects:
            raise ObjectNotFoundError
        return self.objects[key]

    async def delete_prefix(self, prefix: str) -> int:
        self.deleted_prefixes.append(prefix)
        return 1


@dataclass
class FakeRepo:
    state: DocumentState | None = field(default_factory=lambda: DocumentState(1, False))
    job: JobState = field(default_factory=lambda: JobState(succeeded=False))
    stored: list[tuple[int, list[Chunk]]] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    purged: list[UUID] = field(default_factory=list)
    store_result: bool = True
    store_error: Exception | None = None
    begin_calls: int = 0

    async def get_document_state(self, tenant_id: UUID, document_id: UUID) -> DocumentState | None:
        return self.state

    async def begin_job(
        self, tenant_id: UUID, document_id: UUID, version: int, attempt: int
    ) -> JobState:
        self.begin_calls += 1
        return self.job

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
        if self.store_error is not None:
            raise self.store_error
        assert len(chunks) == len(embeddings)
        self.stored.append((version, list(chunks)))
        return self.store_result

    async def fail_job(self, tenant_id: UUID, document_id: UUID, version: int, code: str) -> None:
        self.failed.append(code)

    async def purge_document(self, tenant_id: UUID, document_id: UUID) -> int:
        self.purged.append(document_id)
        return 3


class RecordingPublisher:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str, object, dict[str, str] | None]] = []
        self.fail = False

    async def publish(
        self,
        topic: str,
        key: str,
        value: Envelope | dict[str, object],
        headers: dict[str, str] | None = None,
    ) -> None:
        if self.fail:
            raise TransientIngestionError("KAFKA_DOWN")
        self.sent.append((topic, key, value, headers))

    def topics(self) -> list[str]:
        return [t for t, *_ in self.sent]


def request_for(
    content: bytes,
    mime_type: str,
    *,
    version: int = 1,
    document_id: UUID = DOC,
    tenant: UUID = TENANT,
) -> tuple[Envelope, IngestionRequested]:
    req = IngestionRequested(
        document_id=document_id,
        document_version=version,
        storage_key=f"tenants/{tenant}/documents/{document_id}/original",
        filename="f",
        mime_type=mime_type,
        size_bytes=len(content),
        checksum_sha256=hashlib.sha256(content).hexdigest(),
    )
    envelope = Envelope(
        event_id=uuid4(),
        event_type="document.ingestion.requested",
        version=1,
        occurred_at=datetime(2026, 12, 22, 10, 0, tzinfo=UTC),
        tenant_id=tenant,
        correlation_id="corr-1",
        payload=req.model_dump(mode="json", by_alias=True),
    )
    return envelope, req


# ----------------------------------------------------------------------- file builders


def make_pdf(pages: list[str]) -> bytes:
    """A minimal but valid PDF with one text line per page (no external tools needed)."""
    objects: list[bytes] = []

    def add(body: str | bytes) -> int:
        objects.append(body.encode() if isinstance(body, str) else body)
        return len(objects)

    catalog = add("<< /Type /Catalog /Pages 2 0 R >>")
    page_ids = [4 + 2 * i for i in range(len(pages))]
    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    add(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>")
    add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for text in pages:
        content_id = len(objects) + 2
        add(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
        )
        safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET"
        add(f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream")

    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objects, start=1):
        offsets.append(out.tell())
        out.write(f"{i} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = out.tell()
    out.write(f"xref\n0 {len(objects) + 1}\n".encode())
    out.write(b"0000000000 65535 f \n")
    for off in offsets:
        out.write(f"{off:010d} 00000 n \n".encode())
    trailer = f"trailer\n<< /Size {len(objects) + 1} /Root {catalog} 0 R >>"
    out.write(f"{trailer}\nstartxref\n{xref}\n%%EOF".encode())
    return out.getvalue()


def make_docx(paragraphs: list[tuple[str, str]], table: list[list[str]] | None = None) -> bytes:
    """paragraphs: (style, text) pairs, e.g. ("Heading 1", "Intro")."""
    doc = Document()
    for style, text in paragraphs:
        if style.startswith("Heading"):
            doc.add_heading(text, level=int(style.split()[-1]))
        else:
            doc.add_paragraph(text)
    if table:
        t = doc.add_table(rows=len(table), cols=len(table[0]))
        for r, row in enumerate(table):
            for c, cell in enumerate(row):
                t.cell(r, c).text = cell
    buffer = io.BytesIO()
    doc.save(buffer)
    return buffer.getvalue()


def make_zip_bomb() -> bytes:
    """Looks like a DOCX but declares a huge uncompressed size in a tiny file."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", b"<a/>" + b"0" * 30_000_000)
    return buffer.getvalue()
