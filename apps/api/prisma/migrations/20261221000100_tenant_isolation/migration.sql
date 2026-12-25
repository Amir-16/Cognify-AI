-- Tenant isolation: Row-Level Security, data rules and grants (ADR 0007).
-- Hand-written: Prisma does not model policies, functions or CHECK constraints.
--
-- How it works: every application transaction first runs
--   SELECT set_config('app.tenant_id', <org id or ''>, true),
--          set_config('app.user_id',   <user id or ''>, true);
-- (is_local = true, so the values vanish at COMMIT and never leak to the next
-- request on a pooled connection). The policies below read those values.

-- ---------------------------------------------------------------------------
-- Context helpers
-- ---------------------------------------------------------------------------
-- NULLIF matters: after a transaction that used set_config(..., true) ends, the
-- setting reverts to '' (not NULL) on that connection, and ''::uuid would error.
CREATE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION app_current_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

-- ---------------------------------------------------------------------------
-- Data rules the database enforces itself
-- ---------------------------------------------------------------------------
-- Emails are normalised to lower case by the API; the database guarantees it,
-- so "Ann@x.com" and "ann@x.com" can never become two accounts.
ALTER TABLE users       ADD CONSTRAINT users_email_lowercase       CHECK (email = lower(email));
ALTER TABLE invitations ADD CONSTRAINT invitations_email_lowercase CHECK (email = lower(email));
ALTER TABLE organizations ADD CONSTRAINT organizations_slug_format
  CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');

-- ---------------------------------------------------------------------------
-- Row-Level Security
-- ---------------------------------------------------------------------------
-- FORCE makes policies apply to the table owner too (defence in depth: even a
-- misconfigured connection as cog_migrator cannot read across tenants).
-- Policies wrap the helpers in (SELECT ...) so Postgres evaluates them once per
-- query instead of once per row.
-- One policy per command keeps reads and writes separate: a user may *see* their
-- own memberships in other organizations (org switcher), but may only *write*
-- inside the active tenant.

-- organizations: the tenant itself, plus any organization the user belongs to.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY organizations_select ON organizations FOR SELECT
  USING (
    id = (SELECT app_current_tenant())
    OR EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.organization_id = organizations.id
        AND m.user_id = (SELECT app_current_user_id())
    )
  );
CREATE POLICY organizations_insert ON organizations FOR INSERT
  WITH CHECK (id = (SELECT app_current_tenant()));
CREATE POLICY organizations_update ON organizations FOR UPDATE
  USING (id = (SELECT app_current_tenant()))
  WITH CHECK (id = (SELECT app_current_tenant()));
CREATE POLICY organizations_delete ON organizations FOR DELETE
  USING (id = (SELECT app_current_tenant()));

-- memberships: read your tenant's rows and your own rows; write only in-tenant.
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY memberships_select ON memberships FOR SELECT
  USING (
    organization_id = (SELECT app_current_tenant())
    OR user_id = (SELECT app_current_user_id())
  );
CREATE POLICY memberships_insert ON memberships FOR INSERT
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY memberships_update ON memberships FOR UPDATE
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));
CREATE POLICY memberships_delete ON memberships FOR DELETE
  USING (organization_id = (SELECT app_current_tenant()));

-- invitations: strictly in-tenant. (Looking one up by token, before the invitee
-- is a member, is the audited cog_system path, see ADR 0007.)
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY invitations_all ON invitations FOR ALL
  USING (organization_id = (SELECT app_current_tenant()))
  WITH CHECK (organization_id = (SELECT app_current_tenant()));

-- audit_logs: read and append in-tenant only. Events without a tenant
-- (organization_id IS NULL) are written by cog_system and readable by no app user.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_logs_select ON audit_logs FOR SELECT
  USING (organization_id = (SELECT app_current_tenant()));
CREATE POLICY audit_logs_insert ON audit_logs FOR INSERT
  WITH CHECK (organization_id = (SELECT app_current_tenant()));

-- users and refresh_tokens are identity data, not tenant data: no RLS.
-- The API only ever reads them by the caller's own id, email or token hash.
COMMENT ON TABLE users IS 'Global identity; not tenant-scoped (no RLS). See ADR 0007.';
COMMENT ON TABLE refresh_tokens IS 'Per-user session tokens (hashes only); not tenant-scoped. See ADR 0007.';

-- ---------------------------------------------------------------------------
-- Grants (defaults come from infra/postgres/sql/roles.sql)
-- ---------------------------------------------------------------------------
-- The audit log is append-only for every application role.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM cog_app, cog_system;
-- Applications have no business touching migration history.
REVOKE ALL ON _prisma_migrations FROM cog_app, cog_system;
