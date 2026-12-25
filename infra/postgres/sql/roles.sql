-- Database roles (one source of truth, used by Docker init and integration tests).
-- Idempotent: safe to run again. Must run as a superuser, connected to the app DB.
-- Passwords come from session settings set by the caller, so they never appear here:
--   SET cognify.migrator_password = '...'; SET cognify.app_password = '...';
--   SET cognify.system_password = '...';
--
--   cog_migrator  owns the schema and runs Prisma migrations
--   cog_app       used by the apps: not superuser, not owner, no BYPASSRLS, so RLS always applies
--   cog_system    BYPASSRLS, only for a few audited cross-tenant code paths (ADR 0007)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cog_migrator') THEN
    -- CREATEDB lets `prisma migrate dev` create its temporary shadow database.
    EXECUTE format('CREATE ROLE cog_migrator LOGIN CREATEDB PASSWORD %L',
                   current_setting('cognify.migrator_password'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cog_app') THEN
    EXECUTE format('CREATE ROLE cog_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
                   current_setting('cognify.app_password'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cog_system') THEN
    EXECUTE format('CREATE ROLE cog_system LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD %L',
                   current_setting('cognify.system_password'));
  END IF;

  -- Only our roles may connect to this database.
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO cog_migrator, cog_app, cog_system', current_database());
END
$$;

-- The migrator owns the schema; nobody else can create objects in it.
ALTER SCHEMA public OWNER TO cog_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cog_app, cog_system;

-- Tables the migrator creates later are usable (not ownable) by the apps.
-- Append-only tables (audit_logs) revoke UPDATE/DELETE in their migration.
ALTER DEFAULT PRIVILEGES FOR ROLE cog_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cog_app, cog_system;
ALTER DEFAULT PRIVILEGES FOR ROLE cog_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO cog_app, cog_system;
ALTER DEFAULT PRIVILEGES FOR ROLE cog_migrator IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO cog_app, cog_system;
