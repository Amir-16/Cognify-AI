#!/usr/bin/env bash
# Runs once, as the superuser, when the Postgres volume is first created.
# Creates the database roles; the SQL lives in /opt/cognify/sql/roles.sql
# (infra/postgres/sql/roles.sql), which integration tests run as well.
set -euo pipefail

: "${COG_MIGRATOR_PASSWORD:?COG_MIGRATOR_PASSWORD is required}"
: "${COG_APP_PASSWORD:?COG_APP_PASSWORD is required}"
: "${COG_SYSTEM_PASSWORD:?COG_SYSTEM_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v migrator_pw="$COG_MIGRATOR_PASSWORD" \
  -v app_pw="$COG_APP_PASSWORD" \
  -v system_pw="$COG_SYSTEM_PASSWORD" <<'SQL'
SET cognify.migrator_password = :'migrator_pw';
SET cognify.app_password = :'app_pw';
SET cognify.system_password = :'system_pw';
\i /opt/cognify/sql/roles.sql
SQL
