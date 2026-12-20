# 0005. Use RustFS instead of MinIO for local S3-compatible storage

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0
- **Changes:** `PROJECT_GUIDELINES.md` §2, §13.2 (MinIO → RustFS)

## Context

The approved plan used MinIO as local S3. While implementing Phase 0, the
`minio/minio` and `minio/mc` images were **no longer available on Docker Hub**
(MinIO stopped publishing community builds in 2025). We need a maintained,
S3-compatible server that supports path-style addressing and presigned PUT/GET
URLs (ADR D5, browser uploads).

## Decision

Use **RustFS** (`rustfs/rustfs:1.1.0`, Apache-2.0) as the `storage` service:

- Same model as MinIO: S3 API on 9000, web console on 9001, access/secret key in env.
- Path-style addressing works without DNS setup.
- Presigned GET and PUT are listed as supported in its S3 compatibility matrix.
- The bucket is created by `amazon/aws-cli` (`infra/storage/create-bucket.sh`),
  replacing `mc`.

The apps only see an S3 endpoint and credentials, so the choice stays swappable.
In the cloud we use Amazon S3 (Phase 9).

## Alternatives considered

| Option                     | Why not                                                    |
| -------------------------- | ---------------------------------------------------------- |
| Last published MinIO image | Unmaintained; no security fixes                            |
| Build MinIO from source    | Extra build step and we would own patching                 |
| SeaweedFS                  | Mature, but needs an S3 identities config file; more setup |
| Garage                     | Needs a cluster layout setup step; AGPL                    |
| LocalStack                 | Heavier: it emulates many AWS services we do not need      |

## Consequences

- Local storage works like before; only the image and env var names changed.
- RustFS is younger than MinIO. Phase 2 must verify presigned uploads end to
  end; if anything is missing, SeaweedFS is the fallback.
- Service is named `storage` (not `minio`) so a future swap doesn't rename things.
