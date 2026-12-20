#!/usr/bin/env bash
# Runs once, as the superuser, when the Postgres volume is first created.
# Creates the three roles described in PROJECT_GUIDELINES.md §6.3:
#   cog_migrator  owns the schema and runs Prisma migrations
#   cog_app       used by the apps; NOT superuser, NOT owner, so RLS always applies
#   cog_system    BYPASSRLS, only for audited cross-tenant jobs (outbox publisher)
set -euo pipefail

: "${COG_MIGRATOR_PASSWORD:?COG_MIGRATOR_PASSWORD is required}"
: "${COG_APP_PASSWORD:?COG_APP_PASSWORD is required}"
: "${COG_SYSTEM_PASSWORD:?COG_SYSTEM_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v dbname="$POSTGRES_DB" \
  -v migrator_pw="$COG_MIGRATOR_PASSWORD" \
  -v app_pw="$COG_APP_PASSWORD" \
  -v system_pw="$COG_SYSTEM_PASSWORD" <<'SQL'
-- CREATEDB lets `prisma migrate dev` create its temporary shadow database.
CREATE ROLE cog_migrator LOGIN CREATEDB PASSWORD :'migrator_pw';
CREATE ROLE cog_app      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'app_pw';
CREATE ROLE cog_system   LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS   PASSWORD :'system_pw';

-- Only our roles may connect.
REVOKE CONNECT ON DATABASE :"dbname" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"dbname" TO cog_migrator, cog_app, cog_system;

-- The migrator owns the schema; nobody else can create objects in it.
ALTER SCHEMA public OWNER TO cog_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cog_app, cog_system;

-- Tables the migrator creates later are usable (not ownable) by the apps.
-- Append-only tables (audit_logs) get their UPDATE/DELETE revoked in migrations.
ALTER DEFAULT PRIVILEGES FOR ROLE cog_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cog_app, cog_system;
ALTER DEFAULT PRIVILEGES FOR ROLE cog_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO cog_app, cog_system;
SQL
