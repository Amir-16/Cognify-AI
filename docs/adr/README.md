# Architecture Decision Records

An ADR records one significant decision: the context, what we chose, what we
rejected and what it costs us. Write one whenever a decision is hard to reverse
or changes something in `PROJECT_GUIDELINES.md`. Copy `0000-template.md`, use
the next number and never edit an accepted ADR's decision. Supersede it with a
new one instead.

| #                                                        | Decision                                                                     | Status   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------- | -------- |
| [0001](0001-modular-monolith-plus-ai-service.md)         | A NestJS modular monolith plus one Python AI service                         | Accepted |
| [0002](0002-monorepo-with-pnpm-and-uv.md)                | One monorepo: pnpm workspaces for TypeScript, uv for Python                  | Accepted |
| [0003](0003-postgres-pgvector-prisma-rls.md)             | One PostgreSQL database with pgvector; Prisma migrations; RLS                | Accepted |
| [0004](0004-kafka-with-transactional-outbox.md)          | Kafka (KRaft) with the transactional outbox pattern                          | Accepted |
| [0005](0005-rustfs-for-local-object-storage.md)          | RustFS instead of MinIO for local S3                                         | Accepted |
| [0006](0006-phase-0-tooling-baseline.md)                 | Phase 0 tooling and library baseline                                         | Accepted |
| [0007](0007-session-auth-cookies-and-web-proxy.md)       | Cookie sessions, rotating refresh tokens, same-origin web proxy              | Accepted |
| [0008](0008-ingestion-pipeline-contracts-and-retries.md) | Ingestion pipeline: outbox publisher, shared event fixtures, retries and DLQ | Accepted |
| [0009](0009-retrieval-and-grounded-answers.md)           | Retrieval pipeline, relevance gate and validated citations                   | Accepted |
