# CLAUDE.md — Cognify AI

Multi-tenant RAG knowledge assistant. Organizations upload PDF, DOCX, TXT and CSV files and get grounded, cited answers.

`PROJECT_GUIDELINES.md` is the source of truth for architecture, schema and roadmap. Read the relevant section before changing code. Don't copy it here.

## Your role

Act as Lead Engineer / AI Architect. The owner is using this project to learn AI and backend engineering.

- Explain the trade-offs behind significant choices and give a recommendation.
- Give setup steps the owner can follow.
- Prefer code the owner can understand and defend in an interview over clever code.

## Current status

- Approved phase: **Phase 0 (Foundations)**, implemented 2026-12-20; awaiting the owner's review.
- Not verified yet: the Docker stack (`make up`), because Docker isn't enabled in WSL. CI's `stack` job runs it.
- Next: Phase 1 (Identity & Multi-Tenancy) only after explicit approval.

Update this section when a phase is approved or completed.

## Phase gates

- Implement only the approved phase. Never start the next one on your own.
- A phase is done only when it meets the Definition of Done (guidelines §11.3) and its exit criteria (§14).
- Verify before reporting. If something couldn't be run or tested, say so.
- Stop for approval at the end of each phase.
- A change to an approved decision needs an ADR in `docs/adr/` and an update to the guidelines.

## Architecture boundaries

- `apps/web` (Next.js) talks only to the NestJS API, plus presigned S3 uploads.
- `apps/api` (NestJS) is the only public backend. It owns auth, RBAC, quotas and business data.
- `apps/ai` (Python) is internal only: one codebase run as `ai-api` and `ai-worker`.
- Prisma owns all migrations. Python uses SQLAlchemy Core against those tables.
- No new service without a measured need.
- Controllers/routers → use cases → ports ← adapters. Domain and application code never import framework or vendor SDKs.

## Non-negotiable rules

Tenant isolation:

- The tenant ID comes only from a verified token, never from a request body, path or user-supplied header.
- Every tenant table has `organization_id`, forced Row-Level Security and a cross-tenant leak test.
- Set `app.tenant_id` per transaction. The app's database role is never a superuser or table owner.
- Prefix Redis keys with `t:{orgId}:` and storage keys with `tenants/{orgId}/`.

LLM safety:

- Treat LLM output and uploaded document text as untrusted data.
- The LLM never decides authorization. Validate tool arguments on the server.
- Never render model output as raw HTML.
- If no chunk passes the relevance threshold, answer "not found" without calling the LLM.

Reliability and secrets:

- Kafka consumers are idempotent. Publish events through the transactional outbox.
- Never commit secrets or `.env`. Never log document content or secrets.

## Conventions

- TypeScript: `strict`, `noUncheckedIndexedAccess`, no `any`.
- Python 3.12 via `uv`: full type hints, `mypy --strict`, `ruff`, Pydantic v2 at boundaries.
- API under `/api/v1`, errors as RFC 9457 Problem Details.
- Conventional Commits, short-lived branches.
- Measure retrieval changes against the evaluation set, before and after (from Phase 3).

## Commands

Run from the repo root. `make help` lists everything.

- `make env`: create `.env` with random local secrets (never overwrites)
- `make install`: `pnpm install` + `uv sync`
- `make check`: lint + typecheck + tests + build (CI minus Docker)
- `make infra-up` / `make up` / `make down` / `make reset` (reset deletes data)
- `make dev-api`, `make dev-web`, `make dev-ai-api`, `make dev-ai-worker`: run on host with hot reload
- Single app: `pnpm --filter @cognify/api test`, `uv --directory apps/ai run pytest`

Gotchas:

- NestJS 12 is ESM-only; the API stays CommonJS and Jest runs with `--experimental-vm-modules` (ADR 0006).
- Keep DI tokens in `*.tokens.ts` files to avoid circular imports between modules and providers.
- Don't use `import type` for classes Nest injects (the lint rule is off in `apps/api` for this reason).
- TypeScript is pinned to 6.0.x and ESLint to 9.x on purpose (ADR 0006).
- pnpm only runs install scripts for packages listed under `allowBuilds` in `pnpm-workspace.yaml`.

## Environment

WSL2. As of 2026-12-20: Docker is not enabled in this distro (Docker Desktop → Settings → Resources → WSL Integration). pnpm (via corepack) and uv (`~/.local/bin`) are installed; uv manages Python 3.12 (system Python is 3.10). A system `redis-server` uses port 6379, so the owner's `.env` maps Docker Redis to 6380.
