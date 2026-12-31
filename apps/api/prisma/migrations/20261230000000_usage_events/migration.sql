-- Phase 5: usage metering. One append-only row per metered operation.

-- CreateTable
CREATE TABLE "usage_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID,
    "event_type" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "cost_micros_usd" BIGINT NOT NULL DEFAULT 0,
    "price_version" TEXT NOT NULL,
    "request_id" TEXT,
    "message_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "usage_events_organization_id_created_at_idx"
    ON "usage_events"("organization_id", "created_at");
CREATE INDEX "usage_events_organization_id_event_type_created_at_idx"
    ON "usage_events"("organization_id", "event_type", "created_at");

-- AddForeignKey
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written part
-- ---------------------------------------------------------------------------

-- A deleted user must not erase the organization's cost history: keep the row, drop the link.
ALTER TABLE usage_events ADD CONSTRAINT usage_events_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE usage_events ADD CONSTRAINT usage_events_non_negative
    CHECK (input_tokens >= 0 AND output_tokens >= 0 AND units >= 0 AND cost_micros_usd >= 0);

-- Row-Level Security: strictly in-tenant. Only SELECT and INSERT policies exist, so even without
-- the REVOKE below an UPDATE or DELETE would match no row (ADR 0003, 0007, 0011).
ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_events_select ON usage_events FOR SELECT
  USING (organization_id = (SELECT app_current_tenant()));
CREATE POLICY usage_events_insert ON usage_events FOR INSERT
  WITH CHECK (organization_id = (SELECT app_current_tenant()));

-- Append-only for every application role, like audit_logs.
REVOKE UPDATE, DELETE, TRUNCATE ON usage_events FROM cog_app, cog_system;
