-- Phase 2: documents, chunks, ingestion jobs, outbox, processed events.
-- Requires the `vector` extension (created by infra/postgres/init/01-extensions.sql,
-- and by the integration test setup, because cog_migrator is not a superuser).

-- CreateEnum
CREATE TYPE "document_status" AS ENUM ('PENDING_UPLOAD', 'QUEUED', 'PROCESSING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "ingestion_job_status" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "uploaded_by_id" UUID,
    "filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "checksum_sha256" CHAR(64) NOT NULL,
    "storage_key" TEXT NOT NULL,
    "status" "document_status" NOT NULL DEFAULT 'PENDING_UPLOAD',
    "version" INTEGER NOT NULL DEFAULT 1,
    "failure_code" TEXT,
    "failure_reason" TEXT,
    "page_count" INTEGER,
    "chunk_count" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_chunks" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "document_version" INTEGER NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "token_count" INTEGER NOT NULL,
    "page_number" INTEGER,
    "section_title" TEXT,
    "embedding" vector(384) NOT NULL,
    "embedding_model" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestion_jobs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "document_version" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "status" "ingestion_job_status" NOT NULL DEFAULT 'RUNNING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "chunk_count" INTEGER,
    "page_count" INTEGER,
    "embedding_model" TEXT,
    "error_code" TEXT,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "consumer_name" TEXT NOT NULL,
    "event_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("consumer_name","event_id")
);

-- CreateIndex
CREATE INDEX "documents_organization_id_status_idx" ON "documents"("organization_id", "status");
CREATE INDEX "documents_organization_id_created_at_idx" ON "documents"("organization_id", "created_at");
CREATE INDEX "document_chunks_organization_id_document_id_idx" ON "document_chunks"("organization_id", "document_id");
CREATE UNIQUE INDEX "document_chunks_document_id_document_version_chunk_index_key"
    ON "document_chunks"("document_id", "document_version", "chunk_index");
CREATE UNIQUE INDEX "ingestion_jobs_idempotency_key_key" ON "ingestion_jobs"("idempotency_key");
CREATE INDEX "ingestion_jobs_organization_id_document_id_idx" ON "ingestion_jobs"("organization_id", "document_id");

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written part: rules and indexes Prisma cannot model
-- ---------------------------------------------------------------------------

-- Deduplication: the same bytes can exist once per organization (until deleted).
CREATE UNIQUE INDEX documents_org_checksum_active_key
    ON documents (organization_id, checksum_sha256) WHERE deleted_at IS NULL;

ALTER TABLE documents ADD CONSTRAINT documents_size_positive CHECK (size_bytes > 0);
ALTER TABLE documents ADD CONSTRAINT documents_checksum_hex CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE documents ADD CONSTRAINT documents_version_positive CHECK (version >= 1);
-- The key must live under the document's own tenant prefix (storage isolation, defence in depth).
ALTER TABLE documents ADD CONSTRAINT documents_storage_key_tenant_prefix
    CHECK (storage_key LIKE 'tenants/' || organization_id::text || '/documents/' || id::text || '/%');

-- Full-text search column and vector/text indexes (used from Phase 3).
ALTER TABLE document_chunks
    ADD COLUMN content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;
CREATE INDEX document_chunks_embedding_hnsw ON document_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX document_chunks_content_tsv_gin ON document_chunks USING gin (content_tsv);

-- The outbox publisher's work queue: only unpublished rows, oldest first.
CREATE INDEX outbox_events_unpublished_idx ON outbox_events (created_at) WHERE published_at IS NULL;

-- ---------------------------------------------------------------------------
-- Row-Level Security: strictly in-tenant, for every command (ADR 0003, 0007)
-- ---------------------------------------------------------------------------
ALTER TABLE documents        ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents        FORCE ROW LEVEL SECURITY;
ALTER TABLE document_chunks  ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_chunks  FORCE ROW LEVEL SECURITY;
ALTER TABLE ingestion_jobs   ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_jobs   FORCE ROW LEVEL SECURITY;
ALTER TABLE outbox_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events    FORCE ROW LEVEL SECURITY;
ALTER TABLE processed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_events FORCE ROW LEVEL SECURITY;

CREATE POLICY documents_tenant ON documents FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY document_chunks_tenant ON document_chunks FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY ingestion_jobs_tenant ON ingestion_jobs FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY outbox_events_tenant ON outbox_events FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY processed_events_tenant ON processed_events FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
-- Tenant code may add outbox rows but never edit or remove them; only the
-- publisher (cog_system) marks them published and prunes them.
REVOKE UPDATE, DELETE, TRUNCATE ON outbox_events FROM cog_app;
-- Consumer idempotency records are append-only for everyone.
REVOKE UPDATE, DELETE, TRUNCATE ON processed_events FROM cog_app, cog_system;
