#!/usr/bin/env bash
# Creates .env from .env.example with freshly generated local secrets.
# Each distinct __SECRET_NAME__ placeholder gets one random value, reused
# everywhere it appears (e.g. the app password inside DATABASE_URL).
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -f .env && "${1:-}" != "--force" ]]; then
  echo ".env already exists; leaving it unchanged (use --force to regenerate)."
  echo "Note: Postgres keeps the passwords it was created with until you run 'make reset'."
  exit 0
fi

content="$(cat .env.example)"
for placeholder in $(grep -oE '__SECRET_[A-Z0-9_]+__' .env.example | sort -u); do
  # Hex only, so values are safe inside URLs without escaping.
  secret="$(openssl rand -hex 24)"
  content="${content//"$placeholder"/$secret}"
done

umask 077  # readable only by you
printf '%s\n' "$content" > .env
echo "Created .env with generated local secrets."
