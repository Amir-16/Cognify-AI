# 0008 — Ingestion pipeline: outbox publisher, event contracts, retries and DLQ

- Status: Accepted
- Date: 2026-12-21

## Context

Phase 2 adds uploads and the asynchronous pipeline that turns a file into searchable chunks. The API (TypeScript) and the worker (Python) must agree on event shapes, survive crashes and duplicates, and never let one bad file block the others. Decisions below refine ADR 0004 (outbox) and ADR 0005 (storage).

## Decisions

1. **Upload flow.** Browser → API `POST /documents/uploads` (validates type and size, returns a presigned PUT with signed `Content-Type` and `Content-Length`) → browser PUTs straight to storage → `POST /documents/:id/confirm` (API HEADs the object, then writes the status change and an outbox event in one transaction). File bytes never pass through the API. Duplicates are rejected by a partial unique index on `(organization_id, checksum_sha256)` for non-deleted rows, instead of an `Idempotency-Key` header.
2. **The state machine lives only in the API** (`nextStatusAfter`): PENDING_UPLOAD → QUEUED → PROCESSING → READY / FAILED. Every retry bumps `version`; events carry the version, so a stale event is ignored. The worker reports facts (`started`, `completed`, `failed`); it never writes document status.
3. **Outbox publisher.** One poller selects unpublished rows with `FOR UPDATE SKIP LOCKED` as `cog_system`, publishes with an idempotent producer, marks rows published, and prunes after 7 days. Delivery is at-least-once; consumers deduplicate. Trade-off: ordering is per poll batch, not guaranteed globally. The state machine tolerates this.
4. **Event contracts as shared golden fixtures** (`packages/contracts/fixtures`), each validated by a test on the TypeScript side (zod) and the Python side (pydantic). This deviates from the guideline's code generation (D8): fixtures are simpler to explain and catch drift in CI without a generator. Revisit when there are more than ~10 event types.
5. **Idempotency.** API side: `processed_events (event_id)` inserted in the same transaction as the status change. Worker side: `ingestion_jobs.idempotency_key = documentId:version`; chunks are replaced in one transaction under `FOR SHARE` on the document, so a concurrent delete wins cleanly. Event ids are deterministic (uuid5), so a re-run emits the same ids.
6. **Retries.** The use case classifies errors: permanent (corrupt, unsupported, too large) → `failed` event at once; anything else → `document.ingestion.retry.v1` with `attempt` and `not-before-ms` headers and equal-jitter exponential backoff (cap 600 s). After 5 attempts: DLQ plus a `failed` event with `TEMPORARY_FAILURE`. A replay CLI (`docs/runbooks/dlq-replay.md`) re-publishes DLQ messages; a replayed success moves FAILED → READY.
7. **New topic** `document.ingestion.started.v1`, so the UI can show PROCESSING.
8. **Embeddings run on CPU** with `BAAI/bge-small-en-v1.5` (384 dims). The model is baked into the Docker image at build time and the runtime is offline (`HF_HUB_OFFLINE=1`): no download at startup, no runtime network dependency, but a larger image. Changing the model needs a new vector column and a re-embed; the model name is stored per chunk.
9. **Parsing is untrusted-input handling:** magic-byte check, size and checksum re-verification, page/row/character limits, zip-bomb checks for DOCX, a parse timeout.

## Consequences

- Good: crash-safe, replayable, tenant-isolated (forced RLS on all five new tables; outbox and processed-events are append-only for `cog_app`).
- Cost: more moving parts (outbox, retry topic, DLQ). Each is small and tested.
- Known limits are listed in `PROJECT_GUIDELINES.md` §17 (Phase 2 gaps).
