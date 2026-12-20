# Cognify AI

A multi-tenant RAG knowledge assistant. Organizations upload PDF, DOCX, TXT and
CSV files and ask questions in plain language. Answers are grounded in the
uploaded documents, cite their sources, and say plainly when the documents
don't contain the answer.

> **Status:** Phase 0 (Foundations). Skeleton services, infrastructure, CI. No
> product features yet. See the [roadmap](PROJECT_GUIDELINES.md#14-development-roadmap).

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

Full design: [`PROJECT_GUIDELINES.md`](PROJECT_GUIDELINES.md). Decisions: [`docs/adr`](docs/adr/README.md).

## Prerequisites

| Tool                                    | Version             | Install                                                                           |
| --------------------------------------- | ------------------- | --------------------------------------------------------------------------------- |
| Docker Desktop with **WSL integration** | latest              | Docker Desktop → Settings → Resources → WSL Integration → enable your distro      |
| Node.js                                 | 24.x                | [nvm](https://github.com/nvm-sh/nvm): `nvm install 24`                            |
| pnpm                                    | from `package.json` | `corepack enable pnpm`                                                            |
| uv                                      | latest              | `curl -LsSf https://astral.sh/uv/install.sh \| sh` (installs Python 3.12 for you) |
| make, openssl                           | any                 | `sudo apt install make openssl`                                                   |

Give Docker at least 6 GB of RAM (8 GB recommended once ML models arrive in Phase 2).

## Quick start

```bash
make env        # create .env with random local secrets (git-ignored)
make install    # pnpm + uv dependencies
make up         # build and start everything; waits until all containers are healthy
```

Then open:

| URL                                | What                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| http://localhost:3000              | Web app (shows live system status)                                               |
| http://localhost:4000/health/ready | API readiness: Postgres, Redis, Kafka, storage                                   |
| http://localhost:8000/health/ready | AI service readiness: Postgres, Redis                                            |
| http://localhost:8000/docs         | AI service OpenAPI docs (local development only)                                 |
| http://localhost:9001              | Storage console (keys are `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` in `.env`) |
| http://localhost:8080              | Kafka UI, after `make tools-up`                                                  |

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
make check       # lint + typecheck + tests + build (what CI runs, minus Docker)
make test        # all tests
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
