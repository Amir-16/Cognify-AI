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
