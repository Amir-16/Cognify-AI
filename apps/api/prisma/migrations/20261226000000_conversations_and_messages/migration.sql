-- Phase 4: conversations, messages and the citations an answer used.

-- CreateEnum
CREATE TYPE "message_role" AS ENUM ('USER', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "message_status" AS ENUM ('STREAMING', 'COMPLETE', 'NOT_FOUND', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "role" "message_role" NOT NULL,
    "content" TEXT NOT NULL,
    "status" "message_status" NOT NULL DEFAULT 'COMPLETE',
    "error_code" TEXT,
    "model" TEXT,
    "prompt_version" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "latency_ms" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_citations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "chunk_id" UUID,
    "document_id" UUID,
    "number" INTEGER NOT NULL,
    "filename" TEXT NOT NULL,
    "page_number" INTEGER,
    "section_title" TEXT,
    "snippet" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "message_citations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "conversations_organization_id_user_id_updated_at_idx"
    ON "conversations"("organization_id", "user_id", "updated_at");
CREATE INDEX "messages_conversation_id_created_at_idx" ON "messages"("conversation_id", "created_at");
CREATE UNIQUE INDEX "message_citations_message_id_number_key" ON "message_citations"("message_id", "number");
CREATE INDEX "message_citations_organization_id_message_id_idx"
    ON "message_citations"("organization_id", "message_id");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_citations" ADD CONSTRAINT "message_citations_message_id_fkey"
    FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written part
-- ---------------------------------------------------------------------------

-- The user must be a user row; a deleted user's chats go with them.
ALTER TABLE conversations ADD CONSTRAINT conversations_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
-- A citation outlives re-ingestion and document deletion (the copied snippet still renders).
ALTER TABLE message_citations ADD CONSTRAINT message_citations_chunk_id_fkey
    FOREIGN KEY (chunk_id) REFERENCES document_chunks(id) ON DELETE SET NULL;
ALTER TABLE message_citations ADD CONSTRAINT message_citations_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE SET NULL;

ALTER TABLE messages ADD CONSTRAINT messages_content_length CHECK (char_length(content) <= 20000);
ALTER TABLE message_citations ADD CONSTRAINT message_citations_number_positive CHECK (number >= 1);

-- ---------------------------------------------------------------------------
-- Row-Level Security: strictly in-tenant, for every command (ADR 0003, 0007)
-- ---------------------------------------------------------------------------
ALTER TABLE conversations     ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations     FORCE ROW LEVEL SECURITY;
ALTER TABLE messages          ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages          FORCE ROW LEVEL SECURITY;
ALTER TABLE message_citations ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_citations FORCE ROW LEVEL SECURITY;

CREATE POLICY conversations_tenant ON conversations FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY messages_tenant ON messages FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY message_citations_tenant ON message_citations FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
