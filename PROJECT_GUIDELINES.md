# Cognify AI — Project Guidelines & Architecture Plan

> **Status:** v1, approved. Phase 0 (Foundations) implemented; awaiting review before Phase 1.
> **Owner:** Lead Engineer / AI Architect
> **Last updated:** 2026-12-20

Cognify AI is a multi-tenant RAG knowledge assistant. Organizations upload PDF, DOCX, TXT and CSV files and ask questions in plain language. Answers must be grounded in the uploaded documents, cite their sources, and say plainly when the documents don't contain the answer.

This document is the source of truth for architecture, conventions and the roadmap. Any change to an approved decision gets an ADR in `docs/adr/` and an update here.

---

## Table of Contents

1. [Guiding Principles](#1-guiding-principles)
2. [High-Level Architecture](#2-high-level-architecture)
3. [Service Responsibilities](#3-service-responsibilities)
4. [Communication Flows](#4-communication-flows)
5. [Repository & Folder Structure](#5-repository--folder-structure)
6. [Data Model — ER Diagram & Initial Schema](#6-data-model--er-diagram--initial-schema)
7. [Security & Tenant Isolation](#7-security--tenant-isolation)
8. [RAG & AI Design](#8-rag--ai-design)
9. [Reliability: Retries, Idempotency, DLQ](#9-reliability-retries-idempotency-dlq)
10. [Observability](#10-observability)
11. [Engineering Conventions](#11-engineering-conventions)
12. [Testing Strategy](#12-testing-strategy)
13. [Local Development Environment](#13-local-development-environment)
14. [Development Roadmap](#14-development-roadmap)
15. [Risk Register](#15-risk-register)
16. [Decisions](#16-decisions-approved-2026-12-20)

---

## 1. Guiding Principles

| Principle | What it means in practice |
|---|---|
| **A modular monolith plus one AI service** | Exactly two backend codebases: NestJS for business logic and Python for AI. Inside each, modules have strict boundaries. We split out more services only when a measured need appears. |
| **Isolation at several layers** | Tenant isolation is enforced in the app (guards and scoped repositories) **and** in the database (Postgres Row-Level Security). A bug in one layer must not leak data. |
| **The LLM is untrusted** | LLM output never decides authorization, never calls privileged operations directly, and never gets rendered as raw HTML. Tools run with server-side tenant context. |
| **Expensive work runs asynchronously** | Ingestion, embedding and evaluation run as background jobs driven by Kafka. HTTP requests stay fast. |
| **Everything can be retried and replayed** | Every consumer is idempotent. Failures retry with backoff and then go to a dead-letter queue (DLQ). |
| **Providers are interchangeable** | The LLM, embedder, reranker and storage each sit behind an interface (port). Gemini, Sentence Transformers and S3 (RustFS locally) are adapters. |
| **Free and local first** | Local embeddings, local S3 (RustFS) and self-hosted observability. Gemini free tier, with quota handling built in. |
| **Measure, don't guess** | RAG quality is checked with an evaluation set before and after every retrieval change. |

---

## 2. High-Level Architecture

```mermaid
flowchart LR
    subgraph Client
        WEB[Next.js Web App<br/>App Router + TS]
    end

    subgraph Core["Core Platform (NestJS - modular monolith)"]
        API[REST API /api/v1<br/>Auth · Orgs · RBAC · Documents<br/>Chat · Usage · Feedback · Evals]
        OUTBOX[Outbox Publisher]
        CONS[Event Consumers]
    end

    subgraph AI["AI Service (Python)"]
        AIAPI[FastAPI - internal only<br/>Retrieval · RAG · Agent · SSE]
        WORKER[Ingestion / Eval Worker<br/>Kafka consumer]
    end

    subgraph Data
        PG[(PostgreSQL 16<br/>+ pgvector + RLS)]
        REDIS[(Redis<br/>rate limits · cache · quotas)]
        KAFKA[[Kafka KRaft<br/>events · retries · DLQ]]
        S3[(S3 / RustFS locally<br/>raw files)]
    end

    subgraph External
        GEMINI[Google Gemini API]
    end

    subgraph Obs["Observability"]
        OTEL[OTel Collector]
        PROM[Prometheus]
        TEMPO[Tempo - traces]
        GRAF[Grafana]
    end

    WEB -- HTTPS JSON / SSE --> API
    WEB -- presigned PUT --> S3
    API --> PG
    API --> REDIS
    API -- internal JWT, HTTP + SSE --> AIAPI
    OUTBOX --> KAFKA
    KAFKA --> CONS
    KAFKA --> WORKER
    WORKER --> KAFKA
    WORKER --> S3
    WORKER --> PG
    AIAPI --> PG
    AIAPI --> REDIS
    AIAPI --> GEMINI
    API & AIAPI & WORKER -. OTLP .-> OTEL
    OTEL --> PROM & TEMPO
    PROM & TEMPO --> GRAF
```

### Key architectural decisions (summary)

| # | Decision | Rationale | Trade-off |
|---|---|---|---|
| D1 | **NestJS is the only public backend.** FastAPI is internal and never exposed. | One place for auth, RBAC, quotas, persistence and audit. The AI service stays focused and stateless about business data. | Streaming passes through one extra network hop (NestJS proxies the SSE). |
| D2 | **One Python codebase, two processes** (`ai-api`, `ai-worker`). | Shared domain and adapters. Each process scales on its own. No third service. | Both images carry the ML dependencies (large images). Mitigated by a shared base image. |
| D3 | **One PostgreSQL database** holds relational data and vectors (pgvector). | Transactional consistency, joins for citations, RLS covers vectors too, one less system to run. | Past roughly 10–50M chunks we may need partitioning or a dedicated vector DB. Revisit then. |
| D4 | **Kafka with the transactional outbox pattern.** | Each DB change and its event publish happen exactly once together, so no event is lost on a crash. | More moving parts than publishing directly. Kafka is heavy for MVP scale but specified, and good practice. |
| D5 | **Browser uploads straight to S3 (RustFS locally) with presigned URLs.** | Large files skip the API, which then has no memory or bandwidth bottleneck. | Needs a "confirm upload" step and a server-side check of the file (size, type, checksum) before ingestion. |
| D6 | **Prisma owns all schema migrations.** Python uses SQLAlchemy Core with raw SQL against tables Prisma defines. | One migration source of truth. pgvector columns are declared with `Unsupported("vector(384)")`. | Prisma can't type vector columns. Vector queries live in Python, which is where they belong anyway. |
| D7 | **Postgres RLS keyed on `app.tenant_id`**, set per transaction. | Stops data leaks even if application code forgets a `WHERE organization_id = …`. | Every tenant query has to run inside a transaction that sets the variable. Connection pooling has to use transaction-scoped settings (`set_config(..., true)`). |
| D8 | **Shared event contracts as JSON Schema** in `packages/contracts`, with TS types and Pydantic models generated from them. | The TS and Python sides can't drift apart. | Adds a small codegen step. |

---

## 3. Service Responsibilities

### 3.1 `apps/web` — Next.js (App Router, TypeScript strict)
- UI for auth, the org switcher, the document library (upload, status, delete), chat (streaming, citations, feedback), the usage dashboard, admin and member management, and eval reports.
- Talks **only** to the NestJS API, plus presigned S3 PUTs.
- Auth tokens live in **httpOnly, Secure, SameSite** cookies. JS never reads tokens.
- Renders LLM markdown safely (no raw HTML, sanitized links).

### 3.2 `apps/api` — NestJS (modular monolith)
| Module | Responsibility |
|---|---|
| `auth` | Signup, login, refresh-token rotation, logout, password hashing (Argon2id), JWT issuing |
| `users` | Profile, account status |
| `organizations` | Org CRUD, plan, settings |
| `memberships` | Roles (OWNER/ADMIN/MEMBER/VIEWER), invitations |
| `documents` | Presigned upload URLs, confirm upload, list, delete, re-ingest, status |
| `ingestion` | Writes outbox events; consumes `document.ingestion.*` status events |
| `chat` | Conversations and messages, proxies SSE from the AI service, saves the answer and citations |
| `usage` | Usage events, quota enforcement (Redis counters), cost reports |
| `feedback` | Thumbs up/down and comments on assistant messages |
| `evaluation` | Datasets and cases CRUD, triggers eval runs, shows results |
| `audit` | Append-only audit log of security-relevant actions |
| `health` | Liveness and readiness (DB, Redis, Kafka) |
| `common` / `infrastructure` | Config validation, Prisma (tenant-scoped client), Kafka, Redis, S3, logging, error filter, OTel |

### 3.3 `apps/ai` — Python (FastAPI + worker)
| Component | Responsibility |
|---|---|
| `ai-api` (FastAPI, internal) | `/internal/v1/retrieve`, `/internal/v1/answer` (SSE), `/internal/v1/agent` (SSE). Stateless about conversations: NestJS sends the history. |
| `ai-worker` | Consumes `document.ingestion.requested` (extract → clean → chunk → embed → store) and `evaluation.run.requested`. Publishes completed/failed events. |
| Ports (interfaces) | `LLMProvider`, `EmbeddingProvider`, `Reranker`, `ObjectStorage`, `ChunkRepository`, `TextExtractor` |
| Adapters | `GeminiProvider` (official `google-genai` SDK), `SentenceTransformerEmbedder`, `CrossEncoderReranker`, `S3Storage` (boto3, works with RustFS and AWS S3), `PgVectorChunkRepository` |

### 3.4 Data ownership (who writes what)
| Tables | Write owner |
|---|---|
| organizations, users, memberships, invitations, refresh_tokens, documents (metadata and status), conversations, messages, message_citations, tool_calls, usage_events, feedback, eval_datasets, eval_cases, eval_runs (create), audit_logs, outbox_events | **NestJS** |
| document_chunks, ingestion_jobs, eval_results, eval_runs (status/metrics) | **AI worker** |
| documents.status | The AI worker sends events. **NestJS** applies the state change, so the state machine lives in one place. |

---

## 4. Communication Flows

### 4.1 Synchronous
- **Web → API:** REST + JSON under `/api/v1`, plus SSE for chat streaming. Errors use **RFC 9457 Problem Details**.
- **API → AI service:** HTTP over the internal Docker network. Each call carries a **short-lived internal JWT** (60s, HS256 shared secret for now, asymmetric later) with claims `{sub: userId, tid: tenantId, roles, rid: requestId}`. FastAPI rejects any request without it. **The tenant ID always comes from this token, never from the request body.**

### 4.2 Asynchronous (Kafka topics)

| Topic | Producer | Consumer | Key |
|---|---|---|---|
| `document.ingestion.requested.v1` | API (outbox) | ai-worker | `documentId` |
| `document.ingestion.retry.v1` | ai-worker | ai-worker (delayed) | `documentId` |
| `document.ingestion.dlq.v1` | ai-worker | Ops / admin UI | `documentId` |
| `document.ingestion.completed.v1` | ai-worker | API | `documentId` |
| `document.ingestion.failed.v1` | ai-worker | API | `documentId` |
| `document.deleted.v1` | API (outbox) | ai-worker (purges chunks and S3 object) | `documentId` |
| `evaluation.run.requested.v1` | API (outbox) | ai-worker | `runId` |
| `evaluation.run.completed.v1` | ai-worker | API | `runId` |

Every event uses one envelope:
```json
{
  "eventId": "uuid",
  "eventType": "document.ingestion.requested",
  "version": 1,
  "occurredAt": "ISO-8601",
  "tenantId": "uuid",
  "correlationId": "request/trace id",
  "payload": { }
}
```
Keying by `documentId` keeps all events for one document in order within a partition.

### 4.3 Document ingestion sequence

```mermaid
sequenceDiagram
    autonumber
    participant W as Web
    participant A as NestJS API
    participant S as S3 (RustFS)
    participant P as Postgres
    participant K as Kafka
    participant X as AI Worker

    W->>A: POST /documents/uploads {filename, size, mime, sha256}
    A->>A: RBAC + quota + type/size validation
    A->>P: INSERT document (status=PENDING_UPLOAD)
    A-->>W: presigned PUT URL (short TTL, content-length bound)
    W->>S: PUT file
    W->>A: POST /documents/{id}/confirm
    A->>S: HEAD object (verify size / existence)
    A->>P: TX: status=QUEUED + INSERT outbox_event
    A-->>W: 202 Accepted
    A->>K: Outbox publisher -> ingestion.requested
    K->>X: consume
    X->>P: upsert ingestion_job (idempotency key = docId:version)
    X->>S: GET object, verify sha256 + magic bytes
    X->>X: extract -> clean -> chunk -> embed
    X->>P: TX: delete old chunks for doc/version, insert new chunks
    X->>K: ingestion.completed (or retry / dlq / failed)
    K->>A: consume
    A->>P: status=READY (or FAILED) + audit
    W->>A: poll/SSE status
```

### 4.4 Chat / RAG sequence

```mermaid
sequenceDiagram
    autonumber
    participant W as Web
    participant A as NestJS API
    participant R as Redis
    participant F as FastAPI (ai-api)
    participant P as Postgres
    participant G as Gemini

    W->>A: POST /conversations/{id}/messages (SSE)
    A->>R: rate limit + token quota check
    A->>P: INSERT user message
    A->>F: POST /internal/v1/answer (internal JWT, question, last N turns)
    F->>G: (if follow-up) condense to standalone query
    F->>P: hybrid search under RLS (vector + full-text) -> RRF
    F->>F: cross-encoder rerank, relevance threshold
    alt no chunk passes threshold
        F-->>A: SSE "no_answer" (no LLM call)
    else context found
        F->>G: stream grounded prompt
        G-->>F: tokens
        F-->>A: SSE token events
        F-->>A: SSE citations + usage + done
    end
    A-->>W: relay SSE
    A->>P: INSERT assistant message, citations, usage_event
```

---

## 5. Repository & Folder Structure

One monorepo. **pnpm workspaces** for the TS packages and **uv** for Python. No Turborepo or Nx until build times call for it.

```
cognify-ai/
├── apps/
│   ├── web/                          # Next.js (App Router)
│   │   ├── src/
│   │   │   ├── app/                  # routes: (auth)/, (dashboard)/, api/ (BFF only if needed)
│   │   │   ├── components/           # ui/ (primitives), features/ (chat, documents…)
│   │   │   ├── features/             # feature modules: hooks, api clients, state
│   │   │   ├── lib/                  # fetcher, sse client, auth helpers
│   │   │   └── styles/
│   │   ├── tests/
│   │   └── package.json
│   │
│   ├── api/                          # NestJS
│   │   ├── prisma/
│   │   │   ├── schema.prisma
│   │   │   └── migrations/           # includes raw SQL for RLS, pgvector, indexes
│   │   ├── src/
│   │   │   ├── main.ts
│   │   │   ├── app.module.ts
│   │   │   ├── config/               # typed, validated env (zod)
│   │   │   ├── common/               # guards, decorators, filters, interceptors, pipes
│   │   │   ├── infrastructure/       # prisma, kafka, redis, s3, telemetry, logger
│   │   │   └── modules/
│   │   │       ├── auth/
│   │   │       │   ├── auth.controller.ts
│   │   │       │   ├── auth.service.ts
│   │   │       │   ├── dto/
│   │   │       │   ├── strategies/
│   │   │       │   └── auth.service.spec.ts
│   │   │       ├── organizations/  memberships/  users/
│   │   │       ├── documents/  ingestion/  chat/
│   │   │       ├── usage/  feedback/  evaluation/
│   │   │       └── audit/  health/
│   │   ├── test/                     # e2e + integration (Testcontainers)
│   │   └── package.json
│   │
│   └── ai/                           # Python 3.12, FastAPI + worker
│       ├── pyproject.toml            # uv-managed
│       ├── src/cognify_ai/
│       │   ├── main_api.py           # FastAPI entrypoint
│       │   ├── main_worker.py        # Kafka worker entrypoint
│       │   ├── config.py             # pydantic-settings
│       │   ├── domain/               # entities, value objects (Chunk, Citation, …)
│       │   ├── ports/                # Protocols: LLMProvider, EmbeddingProvider, Reranker…
│       │   ├── application/          # use cases: ingest_document, answer_question, run_agent, run_eval
│       │   │   ├── ingestion/        # extractors, cleaner, chunker, pipeline
│       │   │   ├── retrieval/        # hybrid search, fusion, rerank
│       │   │   ├── generation/       # prompts, citation validation
│       │   │   ├── agent/            # tool registry, loop controller
│       │   │   └── evaluation/
│       │   ├── adapters/             # gemini, sentence_transformers, s3, pgvector, kafka
│       │   ├── api/                  # routers, deps (internal JWT auth), schemas, sse
│       │   ├── workers/              # consumers, retry/DLQ handling
│       │   └── observability/        # logging, otel
│       └── tests/  (unit/, integration/, eval/)
│
├── packages/
│   ├── contracts/                    # JSON Schemas for Kafka events + generated TS types
│   ├── tsconfig/                     # shared strict tsconfig bases
│   └── eslint-config/
│
├── infra/
│   ├── docker/                       # Dockerfiles (api, web, ai base/api/worker)
│   ├── postgres/init/                # extensions, app role (non-superuser)
│   ├── kafka/                        # topic bootstrap script
│   ├── otel/collector.yaml
│   ├── prometheus/prometheus.yml
│   └── grafana/provisioning/         # datasources + dashboards as code
│
├── docs/
│   ├── adr/                          # 0001-modular-monolith.md, …
│   ├── api/                          # OpenAPI exports
│   └── runbooks/                     # DLQ replay, re-embedding, incident steps
│
├── scripts/                          # codegen, seed, eval runner
├── .github/workflows/                # CI: lint, typecheck, test, build
├── docker-compose.yml                # infra + apps
├── docker-compose.observability.yml  # optional profile
├── .env.example                      # documented, no secrets
├── Makefile                          # dev entry points (make up, make test…)
├── pnpm-workspace.yaml
└── PROJECT_GUIDELINES.md
```

---

## 6. Data Model — ER Diagram & Initial Schema

### 6.1 ER Diagram

```mermaid
erDiagram
    ORGANIZATIONS ||--o{ MEMBERSHIPS : has
    USERS ||--o{ MEMBERSHIPS : has
    USERS ||--o{ REFRESH_TOKENS : owns
    ORGANIZATIONS ||--o{ INVITATIONS : issues
    ORGANIZATIONS ||--o{ DOCUMENTS : owns
    USERS ||--o{ DOCUMENTS : uploads
    DOCUMENTS ||--o{ DOCUMENT_CHUNKS : split_into
    DOCUMENTS ||--o{ INGESTION_JOBS : processed_by
    ORGANIZATIONS ||--o{ CONVERSATIONS : owns
    USERS ||--o{ CONVERSATIONS : starts
    CONVERSATIONS ||--o{ MESSAGES : contains
    MESSAGES ||--o{ MESSAGE_CITATIONS : cites
    DOCUMENT_CHUNKS ||--o{ MESSAGE_CITATIONS : referenced_by
    MESSAGES ||--o{ TOOL_CALLS : triggers
    MESSAGES ||--o{ FEEDBACK : receives
    ORGANIZATIONS ||--o{ USAGE_EVENTS : accrues
    ORGANIZATIONS ||--o{ EVAL_DATASETS : owns
    EVAL_DATASETS ||--o{ EVAL_CASES : contains
    EVAL_DATASETS ||--o{ EVAL_RUNS : evaluated_by
    EVAL_RUNS ||--o{ EVAL_RESULTS : produces
    EVAL_CASES ||--o{ EVAL_RESULTS : scored_in
    ORGANIZATIONS ||--o{ AUDIT_LOGS : records

    ORGANIZATIONS {
        uuid id PK
        text name
        citext slug UK
        text plan
        jsonb settings
        timestamptz created_at
        timestamptz deleted_at
    }
    USERS {
        uuid id PK
        citext email UK
        text password_hash
        text full_name
        text status
        timestamptz email_verified_at
        timestamptz created_at
    }
    MEMBERSHIPS {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        member_role role
        timestamptz created_at
    }
    DOCUMENTS {
        uuid id PK
        uuid organization_id FK
        uuid uploaded_by FK
        text title
        text original_filename
        text mime_type
        bigint size_bytes
        text storage_key
        char64 checksum_sha256
        document_status status
        int version
        int page_count
        int chunk_count
        text error_message
        jsonb metadata
        timestamptz deleted_at
    }
    DOCUMENT_CHUNKS {
        uuid id PK
        uuid organization_id FK
        uuid document_id FK
        int document_version
        int chunk_index
        text content
        tsvector content_tsv
        int token_count
        int page_number
        text section_title
        vector384 embedding
        text embedding_model
        jsonb metadata
    }
    INGESTION_JOBS {
        uuid id PK
        uuid organization_id FK
        uuid document_id FK
        text idempotency_key UK
        text status
        int attempt
        text error
        timestamptz started_at
        timestamptz finished_at
    }
    CONVERSATIONS {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        text title
        timestamptz updated_at
    }
    MESSAGES {
        uuid id PK
        uuid organization_id FK
        uuid conversation_id FK
        message_role role
        text content
        text status
        text model
        int input_tokens
        int output_tokens
        int latency_ms
    }
    MESSAGE_CITATIONS {
        uuid id PK
        uuid message_id FK
        uuid chunk_id FK
        uuid document_id FK
        int rank
        real score
        text snippet
    }
    TOOL_CALLS {
        uuid id PK
        uuid message_id FK
        text tool_name
        jsonb arguments
        jsonb result
        text status
        int duration_ms
    }
    USAGE_EVENTS {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        text event_type
        text provider
        text model
        int input_tokens
        int output_tokens
        bigint cost_micros_usd
        text request_id
    }
    FEEDBACK {
        uuid id PK
        uuid message_id FK
        uuid user_id FK
        smallint rating
        text comment
    }
```

*(The diagram leaves out some tables: `refresh_tokens`, `invitations`, `outbox_events`, `processed_events`, `audit_logs` and the eval table columns. They are defined below.)*

### 6.2 Table notes & constraints

**Conventions:** `snake_case`, plural table names, `uuid` PKs (v7 generated by the app, so they sort by time), `created_at` / `updated_at` (`timestamptz`) on every table, soft delete (`deleted_at`) only where users can restore things (organizations, documents, conversations). Every tenant-scoped table has a non-null `organization_id` with an index.

| Table | Key constraints / indexes |
|---|---|
| `memberships` | `UNIQUE (organization_id, user_id)` |
| `refresh_tokens` | `token_hash` (SHA-256 of an opaque token) UK, `family_id` for reuse detection, `expires_at`, `revoked_at` |
| `invitations` | `token_hash` UK, `UNIQUE (organization_id, email) WHERE accepted_at IS NULL` |
| `documents` | `UNIQUE (organization_id, checksum_sha256) WHERE deleted_at IS NULL` (dedup). Status enum: `PENDING_UPLOAD → QUEUED → PROCESSING → READY / FAILED`. Index `(organization_id, status)` |
| `document_chunks` | `UNIQUE (document_id, document_version, chunk_index)`; **HNSW** index on `embedding vector_cosine_ops`; **GIN** on `content_tsv` (generated column: `to_tsvector('english', content)`); btree `(organization_id, document_id)` |
| `ingestion_jobs` | `idempotency_key = '{document_id}:{version}'` UK |
| `messages` | Index `(conversation_id, created_at)` |
| `message_citations` | `chunk_id` FK `ON DELETE SET NULL`, with `snippet` and `document_id` stored, so citations still render after a document is re-ingested |
| `usage_events` | Index `(organization_id, created_at)`. Append-only. Candidate for monthly partitioning later |
| `feedback` | `UNIQUE (message_id, user_id)`, `rating IN (-1, 1)` |
| `outbox_events` | `id, aggregate_type, aggregate_id, event_type, payload jsonb, tenant_id, created_at, published_at, attempts`. Partial index `WHERE published_at IS NULL` |
| `processed_events` | `PRIMARY KEY (consumer_name, event_id)`, the consumer-side idempotency record |
| `audit_logs` | `organization_id, actor_user_id, action, resource_type, resource_id, metadata, ip, user_agent, created_at`. Append-only (the app role has no UPDATE/DELETE grant) |
| `eval_datasets` / `eval_cases` | A case holds `question`, `expected_answer` (optional), `expected_document_ids uuid[]`, `tags` |
| `eval_runs` / `eval_results` | A run holds `config jsonb` (retrieval params, model, prompt version), `status`, `metrics jsonb`. A result holds `answer`, `retrieved_chunk_ids`, `scores jsonb` |

### 6.3 Initial SQL sketch (critical parts only; Prisma migrations will hold the full DDL)

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE document_status AS ENUM ('PENDING_UPLOAD','QUEUED','PROCESSING','READY','FAILED');
CREATE TYPE member_role     AS ENUM ('OWNER','ADMIN','MEMBER','VIEWER');

CREATE TABLE document_chunks (
  id               uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  document_id      uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version int  NOT NULL,
  chunk_index      int  NOT NULL,
  content          text NOT NULL,
  content_tsv      tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  token_count      int  NOT NULL,
  page_number      int,
  section_title    text,
  embedding        vector(384) NOT NULL,
  embedding_model  text NOT NULL,
  metadata         jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, document_version, chunk_index)
);

CREATE INDEX document_chunks_embedding_hnsw
  ON document_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX document_chunks_tsv_gin ON document_chunks USING gin (content_tsv);
CREATE INDEX document_chunks_org_doc ON document_chunks (organization_id, document_id);

-- Row-Level Security (repeated for every tenant-scoped table)
ALTER TABLE document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON document_chunks
  USING (organization_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (organization_id = current_setting('app.tenant_id', true)::uuid);
```

Apps connect as `cog_app`, a **non-superuser, non-owner** role, so RLS can't be bypassed. Migrations run as `cog_migrator`. A separate `cog_system` role with `BYPASSRLS` exists only for cross-tenant system jobs (outbox publisher, usage aggregation) and is used in a few audited code paths.

---

## 7. Security & Tenant Isolation

### 7.1 Authentication
- **Passwords:** Argon2id.
- **Access token:** JWT, 15 min, claims `{sub, tid (active org), role, jti}`, in an httpOnly cookie.
- **Refresh token:** an opaque random value stored **hashed**. It **rotates** on every use, and **reuse detection** revokes the whole token family.
- Switching org issues new tokens after checking membership.
- CSRF: SameSite=Lax cookies plus a double-submit token on state-changing requests.
- Email verification and password reset come in Phase 1b, with the email adapter printing to the console locally.

### 7.2 Authorization (RBAC)
| Permission | OWNER | ADMIN | MEMBER | VIEWER |
|---|:-:|:-:|:-:|:-:|
| Manage billing/plan, delete org | ✅ | | | |
| Manage members & invitations | ✅ | ✅ | | |
| Upload / delete documents | ✅ | ✅ | ✅ | |
| Chat / ask questions | ✅ | ✅ | ✅ | ✅ |
| View usage & costs | ✅ | ✅ | | |
| Manage eval datasets / runs | ✅ | ✅ | | |

Enforced by `@RequirePermission()` plus `PermissionsGuard` in NestJS. Roles map to permissions in code, never in the token alone. Role changes take effect within one access-token lifetime at most. Sensitive actions re-check the role against the DB.

### 7.3 Tenant isolation layers
1. **API:** `TenantContext` comes **only** from the verified JWT (`tid`). It is never read from a path, body or header supplied by the user.
2. **Repository:** a Prisma client extension wraps each tenant-scoped operation in a transaction that runs `SELECT set_config('app.tenant_id', $1, true)` first.
3. **Database:** RLS policies on every tenant table (above).
4. **AI service:** the tenant comes from the internal JWT and is set the same way. Retrieval SQL also filters on `organization_id` explicitly (defense in depth, and it helps the planner).
5. **Object storage:** keys are prefixed `tenants/{orgId}/documents/{docId}/v{n}/…`. Presigned URLs are short-lived and scoped to one key.
6. **Cache:** every Redis key is prefixed `t:{orgId}:`.
7. **Tests:** an automated **cross-tenant leak test suite** runs in CI (org A must never see org B's documents, chunks, conversations or citations).

### 7.4 Upload security
- Allowlist of MIME types **and** extensions, checked again server-side with magic bytes in the worker.
- Max size per plan (default 25 MB), enforced in the presigned policy and on confirm.
- Hard limits during extraction: page count, text length and CSV rows, plus parsing timeouts (zip-bomb and decompression-bomb protection for DOCX).
- Files are never executed. Extraction runs in the worker container with no inbound network exposure.
- Malware scanning (ClamAV) is a Phase 8 option.

### 7.5 LLM-specific security
- **Prompt injection:** retrieved text goes inside clearly delimited context blocks and is treated as *data*. The system prompt tells the model to ignore instructions found inside documents.
- **Tool calls:** the LLM only proposes a tool name and arguments. The server validates the arguments with a Pydantic schema, applies tenant and RBAC context, and enforces allowlists and limits. No tool can delete, share or change permissions.
- **Output:** citation markers are checked against the chunk IDs actually given to the model, and invalid ones are removed. Markdown is rendered without raw HTML.
- **Data egress:** only the top-k relevant chunks are sent to Gemini. Orgs are told that the free tier may use data for product improvement under Google's terms, and plans can switch providers through the abstraction (see Risk R2).
- **Secrets:** env vars only, `.env` git-ignored, `.env.example` documented, plus `gitleaks` in CI.

### 7.6 Abuse & rate limiting
Redis sliding-window limits per user and per org on the auth, upload and chat endpoints. Login gets exponential backoff and lockout.

---

## 8. RAG & AI Design

### 8.1 Ingestion pipeline (ai-worker)
| Stage | Approach |
|---|---|
| **Extract** | PDF: `pypdf` (BSD) with per-page text. We **avoid PyMuPDF because of its AGPL license** in a SaaS. DOCX: `python-docx` (headings kept as sections). TXT: decoding with charset detection. CSV: stdlib `csv` with row groups, repeating the header in each chunk. OCR for scanned PDFs is out of scope for now (flagged as a FAILED reason). |
| **Clean** | Unicode NFKC, de-hyphenation across line breaks, whitespace collapse, removal of repeated headers and footers, control-character stripping. |
| **Chunk** | Structure-aware recursive splitter: section → paragraph → sentence. Target about 400 tokens with about 15% overlap, measured with the embedder's tokenizer. Each chunk keeps `page_number`, `section_title` and `chunk_index`. Parameters live in config, so evals can compare them. |
| **Embed** | `sentence-transformers` with **`BAAI/bge-small-en-v1.5`** (384-dim, CPU-friendly, strong retrieval for its size). Batched, normalized embeddings. The model ID is stored per chunk. |
| **Store** | One transaction: delete this document's old chunks, bulk insert the new ones, update the job. Then emit `completed`. |

Changing the embedding model is a **planned migration**: a new column or table, a background re-embed and a cutover. It's covered in a runbook, which is why `embedding_model` is stored.

### 8.2 Retrieval
1. **Query understanding:** if there is conversation history, the LLM condenses it into a standalone question (cheap call, cached).
2. **Hybrid search** (both inside one tenant under RLS):
   - Vector: cosine distance on the HNSW index, top 30.
   - Keyword: `websearch_to_tsquery` + `ts_rank_cd` on `content_tsv`, top 30.
3. **Fusion:** Reciprocal Rank Fusion (k = 60).
4. **Rerank:** cross-encoder `cross-encoder/ms-marco-MiniLM-L-6-v2` on the top 20 fused results, keeping the top 5–8.
5. **Relevance gate:** if no chunk clears the reranker threshold (tuned with evals), return a **"not found in your documents"** answer **without calling the LLM**. This saves quota and stops hallucinated answers.
6. Optional filters: a subset of documents, date ranges, tags.

> Note: HNSW search followed by a tenant filter can return fewer than k rows. We use pgvector ≥ 0.8 **iterative index scans** (`hnsw.iterative_scan`) and benchmark them. At large scale, we'd partition chunks by tenant or use per-tenant partial indexes.

### 8.3 Generation
- Versioned prompt templates in code (`prompts/answer_v1.py`), with the prompt version recorded on every message, so answers can be traced back to the prompt that produced them.
- The system prompt requires: answer **only** from the context, cite each claim as `[n]`, and say clearly when the context is insufficient.
- Context is assembled up to a token budget, ordered by rerank score, with document title and page metadata on each block.
- Streaming SSE events: `meta`, `token`, `citations`, `usage`, `done`, `error`, `no_answer`.

### 8.4 Provider abstraction (ports)

```python
class LLMProvider(Protocol):
    async def generate(self, request: GenerationRequest) -> GenerationResult: ...
    def stream(self, request: GenerationRequest) -> AsyncIterator[GenerationChunk]: ...
    async def generate_with_tools(
        self, request: GenerationRequest, tools: Sequence[ToolSpec]
    ) -> ToolAwareResult: ...

class EmbeddingProvider(Protocol):
    model_id: str
    dimensions: int
    def embed_documents(self, texts: Sequence[str]) -> list[list[float]]: ...
    def embed_query(self, text: str) -> list[float]: ...

class Reranker(Protocol):
    def rerank(self, query: str, candidates: Sequence[Candidate], top_k: int) -> list[ScoredCandidate]: ...
```

The domain uses its own `GenerationRequest` / `ToolSpec` types. Adapters translate them to the vendor SDK, so no vendor types leak past the adapter. The Gemini adapter uses the official **`google-genai`** SDK. The model name is set by `GEMINI_MODEL` (a current Flash-tier model available on the free tier, checked in Google AI Studio when we implement), never hard-coded. A `FakeLLMProvider` covers tests and offline development.

### 8.5 Tool calling & controlled agentic workflows (Phase 6)
- **Tool registry:** each tool has a name, description, Pydantic arg schema, required permission and timeout.
- Initial tools (all read-only and tenant-scoped): `search_documents`, `list_documents`, `get_document_summary`, `compare_documents`, `calculate`.
- **Loop controller:** max 5 steps, a max token budget, a wall-clock timeout, no repeated identical calls. Each step is saved in `tool_calls` and streamed to the UI ("Searching documents…").
- Anything that changes state (for example "create a report") produces a **draft for the user to confirm**. It never runs on its own.

### 8.6 Usage metering & cost
- Every LLM, embedding and rerank call writes a `usage_event` with the input and output tokens the provider reports (local token counts for local models).
- **Shadow pricing:** a versioned price table in config gives each event a `cost_micros_usd` even on the free tier, so cost dashboards are realistic before billing exists.
- **Quotas:** each plan has monthly limits (questions, tokens, documents, storage). Redis counters are checked before each request and reconciled from Postgres each night.
- **Gemini free-tier protection:** a global Redis token bucket that matches the provider's RPM/RPD limits, and a backoff on `429` responses that respects any retry hints.

### 8.7 Evaluation & feedback (Phase 7)
- **Retrieval metrics** (no LLM needed): Hit@k, Recall@k, MRR against `expected_document_ids`.
- **Answer metrics:** LLM-as-judge with a fixed, versioned judge prompt for **faithfulness** (claims supported by the cited context), **answer relevance** and **correct refusal** (said "not found" when it should have). We implement these ourselves first to learn the mechanics. Ragas stays an option.
- **Regression gate:** a small golden dataset (synthetic company docs in `apps/ai/tests/eval/fixtures`) runs in CI with the fake LLM for retrieval metrics. Full LLM-judged runs happen on demand.
- **User feedback:** 👍/👎 plus a comment per message. The dashboard shows the thumbs-down rate by prompt version and model, and a review queue.

---

## 9. Reliability: Retries, Idempotency, DLQ

| Concern | Mechanism |
|---|---|
| Lost events | **Transactional outbox** in NestJS. A publisher polls `outbox_events` (`FOR UPDATE SKIP LOCKED`), publishes, and marks them published. Delivery is at-least-once. |
| Duplicate events | Consumers record `(consumer, event_id)` in `processed_events` in the same transaction as their side effects. Ingestion is also idempotent by key `docId:version` (delete and re-insert chunks). |
| Transient failures (S3 timeout, DB blip, 429) | Retry in process with exponential backoff and jitter (`tenacity`). Then publish to `…retry.v1` with an `attempt` header and a not-before timestamp. After N=5 attempts, send to `…dlq.v1`. |
| Permanent failures (corrupt file, unsupported type) | No retry. Emit `failed` with a user-facing reason right away. |
| DLQ handling | Admin endpoint and CLI to inspect and replay DLQ messages, plus a runbook in `docs/runbooks/dlq-replay.md`. |
| LLM failures mid-stream | Send an SSE `error` event, save the partial answer as `status=FAILED`, and let the user retry. No silent truncation. |
| Timeouts | Every outbound call has an explicit timeout: Gemini, S3, the AI service and DB statements (`statement_timeout`). |
| Graceful shutdown | Workers finish or commit the current message before exiting. HTTP servers drain connections. |
| Health | `/health/live` and `/health/ready` on every service, used by Compose healthchecks. |

---

## 10. Observability

- **Logs:** structured JSON. NestJS uses `pino` via `nestjs-pino`, Python uses `structlog`. Every line carries `requestId`, `traceId`, `tenantId` and `userId`. No document content or secrets in logs (redaction list).
- **Traces:** the OpenTelemetry SDK in all three backends (`@opentelemetry/sdk-node` with auto-instrumentations; the Python `opentelemetry-instrumentation-fastapi` and related packages). Trace context travels in **Kafka headers**, so one trace covers upload → ingestion → completion. Exported over OTLP to the **OTel Collector**, then **Tempo**.
- **Metrics:** sent to Prometheus through the collector. Key metrics:
  - HTTP latency and error rate per route
  - `ingestion_duration_seconds{stage}`, `ingestion_failures_total{reason}`, consumer lag
  - `retrieval_latency_seconds`, `rerank_latency_seconds`, `llm_ttft_seconds` (time to first token), `llm_tokens_total{direction,model}`
  - `rag_no_answer_total`, `feedback_negative_ratio`
- **Grafana:** dashboards provisioned as code (API overview, Ingestion, RAG quality and latency, Cost and usage). Basic alert rules for DLQ growth, error-rate spikes and Gemini 429s.

---

## 11. Engineering Conventions

### 11.1 General
- **TypeScript:** `strict: true`, `noUncheckedIndexedAccess`, no `any` (lint error). ESLint + Prettier.
- **Python 3.12:** full type hints, `mypy --strict` on `src/`, `ruff` for lint and format, `pydantic` v2 for every boundary.
- **Naming:** TS files `kebab-case`, classes `PascalCase`, variables `camelCase`. Python modules `snake_case`. DB `snake_case`. Kafka topics `domain.entity.event.vN`. Env vars `UPPER_SNAKE` with a service prefix where it helps clarity.
- **API:** `/api/v1/...`, plural nouns, cursor pagination (`?cursor=&limit=`), `Idempotency-Key` header supported on POSTs that create resources.
- **Errors:** RFC 9457 Problem Details `{type, title, status, detail, instance, code, traceId}`. One global exception filter in NestJS and one exception handler in FastAPI. Internal errors are never exposed.
- **Config:** each service validates its env at startup (zod in Nest, pydantic-settings in Python) and fails fast.
- **Layering rule:** controllers and routers → application services or use cases → ports ← adapters. The domain and application layers never import framework or vendor SDKs.

### 11.2 Git workflow
- Trunk-based: short-lived branches `feat/…`, `fix/…`, `chore/…`, PRs into `main`.
- **Conventional Commits.**
- CI must pass: lint, typecheck, unit plus integration tests, build, `gitleaks`.
- An ADR for every significant decision (template in `docs/adr/0000-template.md`).

### 11.3 Definition of Done (per phase)
- [ ] Only the approved scope is implemented
- [ ] Unit and integration tests pass, and the relevant tenant-isolation tests pass
- [ ] Lint, typecheck and CI are green
- [ ] `.env.example`, README and setup steps are updated
- [ ] Security, performance and scalability notes are written for the phase
- [ ] Manually verified end to end through Docker Compose

---

## 12. Testing Strategy

| Level | NestJS | Python | Web |
|---|---|---|---|
| Unit | Jest (Nest default), services with mocked ports | pytest, pure functions (chunker, RRF, citation validator, prompt builder) | Vitest + Testing Library |
| Integration | Testcontainers (Postgres+pgvector, Redis, Kafka), real Prisma + RLS | Testcontainers, real pgvector queries, fake LLM | — |
| Contract | Generated types from `packages/contracts`, schema validation tests on produced and consumed events | Same, on the Pydantic side | — |
| Security | Cross-tenant leak suite, RBAC matrix tests | Internal JWT enforcement tests | — |
| E2E | Supertest across modules | — | Playwright on critical flows (Phase 4+) |
| RAG quality | — | Golden-set retrieval metrics in CI, LLM-judge on demand | — |
| Load | k6 scripts for chat and upload (Phase 8) | | |

Coverage targets: ≥ 80% on domain and application layers. We don't chase coverage on glue code.

---

## 13. Local Development Environment

### 13.1 Prerequisites (WSL2)
| Tool | Version | Notes |
|---|---|---|
| Docker Desktop with **WSL integration enabled** | latest | Docker Desktop → Settings → Resources → WSL Integration |
| Node.js | 24.x | Enable pnpm with `corepack enable pnpm` |
| Python | 3.12 via **uv** | System Python is 3.10; uv manages a separate 3.12 |
| RAM for Docker | ≥ 8 GB recommended | Kafka, Postgres and the ML models are the heaviest |
| Gemini API key | free, from Google AI Studio | Goes in `.env` only |

### 13.2 Docker Compose services

| Service | Image (pinned at implementation time) | Port (host) | Profile |
|---|---|---|---|
| `postgres` | `pgvector/pgvector` (PG 16 tag) | 5432 | core |
| `redis` | `redis` 8.x | 6379 | core |
| `kafka` | `apache/kafka` (KRaft, single node, no ZooKeeper) | 9092 | core |
| `kafka-init` | same, creates topics then exits | — | init |
| `kafka-ui` | `kafbat/kafka-ui` (maintained fork) | 8080 | tools |
| `storage` | `rustfs/rustfs` (+ `amazon/aws-cli` init to create the bucket). Replaces MinIO, see ADR 0005 | 9000 / 9001 | core |
| `api` | built from `infra/docker/api.Dockerfile` | 4000 | app |
| `ai-api` | built (shared Python base) | internal only (8000 exposed in dev) | app |
| `ai-worker` | built | — | app |
| `web` | built / `next dev` | 3000 | app |
| `otel-collector`, `prometheus`, `tempo`, `grafana` | official images | 4317/4318, 9090, 3200, 3001 | observability |

- **Hybrid dev mode (recommended):** run the infrastructure in Docker (`make infra-up`) and the apps on the host with hot reload (`pnpm dev`, `uv run …`). Full containers (`make up`) for verification.
- ML model weights are cached in a named volume (`hf-cache`), so they download once.
- Seed script: a demo org, users for every role, and sample documents.

### 13.3 Environment variables (excerpt of `.env.example`)
The authoritative, current list is `.env.example`. The excerpt below is the target set across all phases; each phase adds its variables when it uses them.

```dotenv
# --- Shared ---
NODE_ENV=development
LOG_LEVEL=info
# --- Postgres ---
DATABASE_URL=postgresql://cog_app:change-me@localhost:5432/cognify
DATABASE_MIGRATOR_URL=postgresql://cog_migrator:change-me@localhost:5432/cognify
# --- Auth ---
JWT_ACCESS_SECRET=
JWT_ACCESS_TTL=15m
REFRESH_TOKEN_TTL_DAYS=30
INTERNAL_SERVICE_JWT_SECRET=
# --- Redis / Kafka ---
REDIS_URL=redis://localhost:6379
KAFKA_BROKERS=localhost:9092
# --- Storage ---
S3_ENDPOINT=http://localhost:9000
S3_REGION=us-east-1
S3_BUCKET=cognify-documents
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
S3_FORCE_PATH_STYLE=true
# --- AI ---
AI_SERVICE_URL=http://localhost:8000
LLM_PROVIDER=gemini            # gemini | fake
GEMINI_API_KEY=
GEMINI_MODEL=                  # set to a current free-tier Flash model
EMBEDDING_MODEL=BAAI/bge-small-en-v1.5
RERANKER_MODEL=cross-encoder/ms-marco-MiniLM-L-6-v2
# --- Observability ---
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

### 13.4 Make targets (planned)
`make infra-up` · `make infra-down` · `make up` · `make migrate` · `make seed` · `make test` · `make lint` · `make codegen` · `make eval` · `make obs-up`

---

## 14. Development Roadmap

Each phase ends with a working, demo-able increment and an approval gate.

| Phase | Name | Scope | Exit criteria |
|---|---|---|---|
| **0** | **Foundations** | Monorepo (pnpm + uv); NestJS, FastAPI and Next.js skeletons with health endpoints; Compose infra (Postgres+pgvector, Redis, Kafka KRaft, S3 storage); validated config; structured logging with request IDs; global error handling (Problem Details); lint, format and typecheck; GitHub Actions CI; ADR template plus the first ADRs | `make infra-up && make up` brings everything up healthy; CI is green; `/health/ready` checks every dependency |
| **1** | **Identity & Multi-Tenancy** | Prisma schema and migrations (users, orgs, memberships, refresh tokens, invitations, audit_logs); DB roles and RLS; signup, login, refresh rotation, logout; org creation and switching; RBAC guards; invitations; rate limiting on auth; web pages for auth, org switcher and members | Cross-tenant leak tests and RBAC matrix tests pass; refresh-token reuse detection works |
| **2** | **Document Upload & Ingestion** | Presigned upload and confirm; document CRUD and dedup; outbox and Kafka publisher; ai-worker: extract (PDF/DOCX/TXT/CSV), clean, chunk, embed (bge-small), store in pgvector; ingestion jobs, retries, retry topic, DLQ; status events back to NestJS; deletion purge; web document library with live status | Upload 4 file types → READY with chunks; a corrupt file → FAILED with a reason; killing the worker mid-job → no duplicates after restart; DLQ replay works |
| **3** | **Retrieval & Grounded Q&A** | LLM, embedding and reranker ports and adapters (Gemini + fake); vector search, then hybrid + RRF, then cross-encoder rerank; relevance gate ("not found"); prompt v1; citation validation; non-streaming `/answer` via NestJS; retrieval eval baseline (golden set, Hit@k/MRR) | Correct cited answers on sample docs; a clear "not found" for out-of-scope questions; baseline metrics recorded |
| **4** | **Conversational Chat & Streaming** | Conversations and messages; query condensation for follow-ups; SSE end to end (FastAPI → NestJS → Next.js); citations UI with document and page preview; cancel and retry; history limits | A multi-turn chat streams tokens; citations link to the source page; a mid-stream failure is handled |
| **5** | **Usage Metering, Quotas & Cost** | usage_events; shadow pricing; plan quotas with Redis counters; Gemini global rate limiter and 429 handling; usage dashboard for admins | Quotas block over-limit requests with a clear error; the dashboard matches the DB |
| **6** | **Tool Calling & Agentic Workflows** | Tool registry; read-only tools; bounded agent loop; saved and streamed tool steps; user-confirmed drafts | The agent answers multi-step questions within its limits; malicious tool arguments and prompt-injected docs can't cross tenants or escalate |
| **7** | **Evaluation & Feedback** | Feedback UI and API; eval datasets, runs and results; LLM-judge (faithfulness, relevance, refusal); comparing runs (chunk size, k, reranker on/off); CI regression gate | Eval report compares at least 2 configs; feedback dashboard works |
| **8** | **Observability & Hardening** | OTel traces across HTTP and Kafka; Prometheus metrics; Grafana dashboards and alerts; k6 load tests; security pass (headers, CSP, dependency audit, optional ClamAV); backup and restore runbook | One trace covers upload → ready; dashboards are populated; load-test report and fixes |
| **9** | **Cloud Deployment** | AWS: S3, RDS Postgres (pgvector supported), a managed or self-hosted Kafka decision, ECS Fargate *or* one EC2 with Compose (decided by cost), Secrets Manager, TLS, CI/CD deploy, infra as code (Terraform) | A public demo environment, deployed from CI |

**Learning milestones along the way:** embeddings and vector indexes (P2), retrieval quality and reranking (P3), LLM streaming and prompt design (P4), LLM economics (P5), agents and tool safety (P6), RAG evaluation (P7), production operations (P8–9).

---

## 15. Risk Register

| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | Gemini free-tier rate and daily limits | Chat fails under light load | Global token bucket, relevance gate (skip the LLM when there's no context), caching condensed queries, `fake` provider for development and tests, provider abstraction to swap or add a paid tier |
| R2 | Free-tier data-use terms | Privacy issue for real customer data | Document clearly; demo data only on the free tier; paid tier or another provider for real tenants |
| R3 | RLS misconfiguration (superuser or owner connection bypasses it) | Cross-tenant data leak | Non-owner `cog_app` role, `FORCE ROW LEVEL SECURITY`, leak test suite in CI |
| R4 | Filtered HNSW recall loss in multi-tenant search | Missing relevant chunks | pgvector iterative scans, benchmark recall, tenant partitioning later |
| R5 | CPU-bound embedding and reranking | Slow ingestion, chat latency | Batching, small models, separate worker scaling, query-embedding cache, optional ONNX later |
| R6 | Prompt injection through uploaded docs | Data exfiltration or misleading answers | Delimited context, read-only tools, server-side authz, citation validation, no raw HTML |
| R7 | Kafka operational complexity locally (memory, startup ordering) | Developer friction | Single-node KRaft, healthchecks, topic init container, `make` targets |
| R8 | Scanned PDFs or complex tables extract poorly | Bad answers | Detect low text density and fail with a clear reason; OCR as a later enhancement |
| R9 | Changing the embedding model invalidates vectors | Re-index cost and downtime | `embedding_model` column, re-embed runbook, dual-column cutover |
| R10 | Scope creep and overengineering | Slow progress | Phase gates, ADRs, "no new service without a measured need" rule |

---

## 16. Decisions (approved 2026-12-20)

These defaults were approved together with Phase 0:

1. **Membership model:** a user can belong to **several organizations** (membership table plus org switcher). *Default: yes.*
2. **ORM / migrations:** **Prisma** owns migrations, with Python using SQLAlchemy Core for vector queries. *(The alternative is Drizzle, which has native pgvector and RLS policy support but a smaller NestJS ecosystem.)*
3. **Embedding model:** `BAAI/bge-small-en-v1.5` (384-dim, English-focused). *If you need multilingual documents, I'd pick a multilingual E5 model instead, and the vector dimension changes.*
4. **Observability trace backend:** **Grafana Tempo** (adds one container to the stack you specified). Prometheus alone can't store traces.
5. **Phase 1 scope:** Phase 1 is preceded by **Phase 0 (Foundations)**. *I propose implementing Phase 0 next, then Phase 1 after review.*

Deviations found during implementation are recorded as ADRs in `docs/adr/` (0005: RustFS instead of MinIO; 0006: tooling versions).
