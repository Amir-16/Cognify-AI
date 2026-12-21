#!/usr/bin/env bash
# Creates the private documents bucket in local S3 (RustFS). Safe to re-run.
set -euo pipefail

: "${S3_BUCKET:?S3_BUCKET is required}"
# RustFS has no per-bucket DNS, so use path-style URLs (http://storage:9000/bucket).
aws configure set default.s3.addressing_style path

if aws s3api head-bucket --bucket "$S3_BUCKET" 2>/dev/null; then
  echo "Bucket '$S3_BUCKET' already exists"
else
  aws s3api create-bucket --bucket "$S3_BUCKET"
  echo "Created bucket '$S3_BUCKET'"
fi

# Browsers PUT files straight to storage with presigned URLs (guidelines D5), which is a
# cross-origin request from the web app. Allow only that origin, only PUT.
: "${WEB_ORIGIN:=http://localhost:3000}"
cors_file="$(mktemp)"
cat > "$cors_file" <<JSON
{"CORSRules":[{"AllowedOrigins":["${WEB_ORIGIN}"],"AllowedMethods":["PUT"],"AllowedHeaders":["*"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":3000}]}
JSON
if aws s3api put-bucket-cors --bucket "$S3_BUCKET" --cors-configuration "file://$cors_file"; then
  echo "CORS configured for $WEB_ORIGIN"
else
  # Not fatal here, but browser uploads will fail until it is fixed (see ADR 0005).
  echo "WARNING: could not set bucket CORS; browser uploads may be blocked" >&2
fi
rm -f "$cors_file"
