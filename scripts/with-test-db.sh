#!/usr/bin/env bash
# Runs a command with a throwaway, fully migrated test database (real roles, pgvector, RLS).
#
#   ./scripts/with-test-db.sh uv --directory apps/ai run pytest -m integration
#
# Uses TEST_DATABASE_URL (a superuser URL) if set; otherwise the local Docker Postgres from .env
# (`make infra-up` first). It only creates a new `cognify_test_*` database next to yours and
# never touches the existing one.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${TEST_DATABASE_URL:-}" ]]; then
  if [[ ! -f .env ]]; then
    echo "No .env and no TEST_DATABASE_URL. Run 'make env && make infra-up', or set TEST_DATABASE_URL." >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
  TEST_DATABASE_URL="postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_HOST_PORT:-5432}/postgres"
  export TEST_DATABASE_URL
fi

eval "$(node scripts/prepare-test-db.mjs)"
exec "$@"
