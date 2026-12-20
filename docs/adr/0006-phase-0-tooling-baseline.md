# 0006. Phase 0 tooling and library baseline

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0

## Context

Phase 0 fixes the toolchain every later phase builds on. Several "latest"
versions turned out to be incompatible with each other, so the choices are
recorded here.

## Decision

| Area                  | Choice                                                                                    | Why                                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript            | **6.0.x**, not 7.x                                                                        | typescript-eslint and eslint-config-next support only `<6.1` (TS 7 is the new Go-based compiler; the ecosystem hasn't caught up) |
| ESLint                | **9.39**, not 10                                                                          | Next's React, import and jsx-a11y plugins declare ESLint ≤ 9. Revisit when they support 10                                       |
| Lint rules            | typescript-eslint `strictTypeChecked`                                                     | Type-aware rules catch real bugs (floating promises, unsafe `any`)                                                               |
| NestJS tests          | Jest 30 + ts-jest, run with `--experimental-vm-modules`                                   | NestJS 12 ships ESM-only packages; this is how Nest's own CommonJS starter runs Jest                                             |
| Next.js tests         | Vitest                                                                                    | Native ESM, fast, recommended for Next                                                                                           |
| Config validation     | zod (TS), pydantic-settings (Python)                                                      | Fail fast at startup; error messages name variables, never values                                                                |
| Logging               | pino via nestjs-pino (TS), structlog (Python)                                             | JSON in containers, request ID on every line, credentials redacted                                                               |
| Errors                | RFC 9457 Problem Details in both backends                                                 | One error format; unexpected errors never leak internals                                                                         |
| Health checks         | Own small `HealthIndicator` interface instead of `@nestjs/terminus`                       | ~60 lines, easy to read and mirror in Python; responses show only up/down, details go to logs                                    |
| Health semantics      | `/health/live` = process up; `/health/ready` = all dependencies reachable (503 otherwise) | Liveness never depends on the DB, so an outage doesn't restart healthy containers                                                |
| Redis client          | `redis` (node-redis) and `redis-py`                                                       | node-redis is Redis's recommended Node client; ioredis is in maintenance mode                                                    |
| Kafka client (Node)   | `@confluentinc/kafka-javascript`                                                          | Maintained, librdkafka-based, KafkaJS-compatible API. KafkaJS is unmaintained                                                    |
| Kafka client (Python) | `aiokafka`                                                                                | Native asyncio; simpler to learn than wrapping confluent-kafka in threads                                                        |
| DB access (Python)    | SQLAlchemy Core (async) + psycopg 3                                                       | As planned in D6; used now for the readiness check                                                                               |
| Redis image           | 8.x (plan said 7.x)                                                                       | Current supported line                                                                                                           |
| Kafka UI              | `kafbat/kafka-ui` (plan said provectuslabs)                                               | Maintained community fork; the original is abandoned                                                                             |
| Containers            | Multi-stage builds, non-root users, host ports bound to 127.0.0.1                         | Small images, least privilege, nothing exposed to your network                                                                   |
| CI                    | GitHub Actions pinned to commit SHAs; gitleaks; Docker stack smoke test                   | Supply-chain safety; verifies Compose and Dockerfiles end to end                                                                 |

## Consequences

- We are one major version behind on TypeScript and ESLint, on purpose.
  Dependabot will propose upgrades; take them when the plugins support them.
- Jest prints no ESM warnings, but it relies on an experimental Node flag. If it
  breaks in a future Node release, switch the API to Vitest (Nest's ESM starter uses it).
