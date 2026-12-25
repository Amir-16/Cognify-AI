# Cognify AI

A multi-tenant RAG knowledge assistant. Organizations upload PDF, DOCX, TXT and
CSV files and ask questions in plain language. Answers are grounded in the
uploaded documents, cite their sources, and say plainly when the documents
don't contain the answer.

## What it does

Companies keep knowledge in scattered PDFs, Word files, text notes and spreadsheets.
Cognify AI gives each organization a private workspace where that knowledge becomes
searchable by asking questions in plain language.

1. **Create a workspace.** Sign up, create an organization and invite your team with roles
   (owner, admin, member, viewer).
2. **Upload documents.** PDF, DOCX, TXT and CSV files are processed in the background:
   text is extracted, split into passages and indexed for semantic search.
3. **Ask questions.** The assistant finds the most relevant passages and writes an answer
   from them only, with citations that point back to the source document and page.
4. **Trust the answer.** If the documents don't contain the answer, it says so instead of
   guessing.

### Principles

- **Private by design.** Every organization's data is isolated at several layers: the
  API, the database (Row-Level Security), object storage and cache. One organization can
  never see another's documents, answers or history.
- **Grounded answers.** Responses come from your documents, not the model's memory, and
  every claim is traceable to a source.
- **Safe with untrusted content.** Uploaded text and model output are treated as data,
  never as instructions or HTML, and the model never decides who is allowed to do what.
- **Built to run and to learn from.** Clear boundaries between services, documented
  decisions ([ADRs](docs/adr/README.md)) and automated tests, so each part can be
  understood and changed on its own.

### Built with

| Area       | Technology                                                            |
| ---------- | --------------------------------------------------------------------- |
| Web        | Next.js (App Router), React, TypeScript                               |
| API        | NestJS, Prisma, Zod                                                   |
| AI service | Python 3.12, FastAPI, SQLAlchemy Core, Pydantic                       |
| Data       | PostgreSQL with pgvector, Redis, Kafka (KRaft), S3-compatible storage |
| Quality    | Jest, Vitest, pytest, Testcontainers, GitHub Actions, gitleaks        |

## Architecture

```
Browser ──► web (Next.js) ──► api (NestJS, public) ──► ai-api (FastAPI, internal)
                                 │                        │
                                 ▼                        ▼
              Postgres + pgvector · Redis · Kafka · S3 (RustFS locally)
                                 ▲
                         ai-worker (Python, Kafka consumer)
```

| Path        | What it is                                                                 |
| ----------- | -------------------------------------------------------------------------- |
| `apps/web`  | Next.js (App Router, TypeScript)                                           |
| `apps/api`  | NestJS modular monolith: the only public backend                           |
| `apps/ai`   | Python 3.12: `ai-api` (FastAPI) and `ai-worker`, one codebase              |
| `packages/` | Shared TypeScript and ESLint config                                        |
| `infra/`    | Dockerfiles, Postgres init (roles, extensions), Kafka topics, bucket setup |
| `docs/adr/` | Architecture decision records                                              |

Architecture decisions: [`docs/adr`](docs/adr/README.md).

## Prerequisites

| Tool                                    | Version             | Install                                                                           |
| --------------------------------------- | ------------------- | --------------------------------------------------------------------------------- |
| Docker Desktop with **WSL integration** | latest              | Docker Desktop → Settings → Resources → WSL Integration → enable your distro      |
| Node.js                                 | 24.x                | [nvm](https://github.com/nvm-sh/nvm): `nvm install 24`                            |
| pnpm                                    | from `package.json` | `corepack enable pnpm`                                                            |
| uv                                      | latest              | `curl -LsSf https://astral.sh/uv/install.sh \| sh` (installs Python 3.12 for you) |
| make, openssl                           | any                 | `sudo apt install make openssl`                                                   |

Give Docker at least 6 GB of RAM (8 GB recommended for the ML models).

## Quick start

```bash
make env        # create .env with random local secrets (git-ignored)
make install    # pnpm + uv dependencies
make up         # build and start everything; waits until all containers are healthy
```

Then open:

| URL                                | What                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| http://localhost:3000              | Web app: sign up, sign in, organizations, members (and live system status)       |
| http://localhost:4000/health/ready | API readiness: Postgres, Redis, Kafka, storage                                   |
| http://localhost:8000/health/ready | AI service readiness: Postgres, Redis                                            |
| http://localhost:8000/docs         | AI service OpenAPI docs (local development only)                                 |
| http://localhost:9001              | Storage console (keys are `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` in `.env`) |
| http://localhost:8080              | Kafka UI, after `make tools-up`                                                  |

### Try it

1. Open http://localhost:3000/signup and create an account (this also creates your first organization).
2. Open **Members**, invite an email address and copy the one-time link (emails are not sent locally).
3. Open the link in a private window, sign up with that email, then accept the invitation.
4. Open **Documents**, upload a PDF, DOCX, TXT or CSV file and watch it go from queued to ready.
5. Open **Ask** and question your documents. Answers cite their sources, and questions your documents don't cover get a plain "not found". Without `GEMINI_API_KEY` the local stack uses a fake model that only quotes the best source, so set `LLM_PROVIDER=gemini` and `GEMINI_API_KEY` in `.env` for real answers.

`make down` stops everything and keeps your data. `make reset` deletes all local data.

### Hybrid mode (recommended for development)

Run the infrastructure in Docker and the apps on your machine with hot reload:

```bash
make infra-up
make dev-api        # terminal 1 · http://localhost:4000
make dev-ai-api     # terminal 2 · http://localhost:8000
make dev-ai-worker  # terminal 3
make dev-web        # terminal 4 · http://localhost:3000
```

Apps on the host read the root `.env`. Containers get the same values with
Docker hostnames (see `docker-compose.yml`).

### Port already in use?

Every host port can be changed in `.env` (`POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`, …).
For example, if a system Redis already uses 6379, set `REDIS_HOST_PORT=6380` and
use port 6380 in `REDIS_URL`. Or stop the system service: `sudo systemctl disable --now redis-server`.

## Everyday commands

```bash
make help        # list every target
make check       # lint + typecheck + tests + build (the full local quality gate)
make test        # unit tests (no Docker needed)
make test-int    # API integration tests: RLS, RBAC, auth, documents (needs Docker)
make test-int-ai # Python integration tests: search, isolation, retrieval quality (needs Docker)
make eval        # retrieval evaluation report: Hit@k, MRR, relevance threshold sweep
make format      # auto-format TypeScript and Python
make logs        # follow container logs
```

## Health endpoints

Every backend exposes the same two probes:

- `GET /health/live`: the process is running (never checks dependencies).
- `GET /health/ready`: every dependency is reachable, `200`; otherwise `503`.
  The body lists each dependency as `up`/`down`. Error details go to logs only.

Errors from both backends use [RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457)
(`application/problem+json`) with a stable `code` and a `traceId` matching the
`X-Request-Id` response header.

## Troubleshooting

| Symptom                                       | Fix                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `docker: command not found` in WSL            | Enable WSL integration in Docker Desktop, then restart the terminal        |
| `run make env` error from Compose             | `.env` is missing: run `make env`                                          |
| Postgres auth fails after regenerating `.env` | Passwords are set when the volume is created: `make reset`, then `make up` |
| `port is already allocated`                   | Change the matching `*_HOST_PORT` in `.env` (see above)                    |
| Kafka unhealthy right after start             | It needs ~20–30 s; `make up` waits for it                                  |
