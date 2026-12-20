# 0002. Use one monorepo with pnpm workspaces and uv

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0

## Context

Three apps (web, api, ai) share contracts, config and CI. Changes often span
several of them (for example a new event type). Builds are still small.

## Decision

- One Git repository.
- **pnpm workspaces** for TypeScript (`apps/api`, `apps/web`, `packages/*`).
  Shared `@cognify/tsconfig` and `@cognify/eslint-config` packages.
- **uv** for Python (`apps/ai`), with a lockfile and a uv-managed Python 3.12.
- Versions are pinned exactly; the lockfiles are committed.
- pnpm runs dependency install scripts only for packages approved in
  `pnpm-workspace.yaml` (`allowBuilds`), a supply-chain safeguard.
- No Turborepo or Nx until build times call for it.

## Alternatives considered

| Option                 | Why not                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| One repo per app       | Cross-app changes need coordinated PRs; contracts drift                                       |
| npm or Yarn workspaces | pnpm is faster, stricter about undeclared dependencies, and blocks install scripts by default |
| Poetry or pip-tools    | uv is much faster and also manages the Python version                                         |
| Turborepo / Nx         | Extra tooling for problems we don't have yet                                                  |

## Consequences

- One PR can change an event contract and both of its consumers.
- Root `Makefile` targets hide the two toolchains (`make test`, `make lint`).
- CI runs separate Node and Python jobs.
