# 0001. Use a NestJS modular monolith plus one Python AI service

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0

## Context

The product needs business logic (auth, tenants, RBAC, quotas, billing data) and
AI work (embeddings, retrieval, LLM calls). The best AI libraries are in Python.
The team is small and is learning, so operational overhead must stay low.

## Decision

Two backend codebases only:

- `apps/api` (NestJS) is a modular monolith and the **only public backend**. It
  owns auth, RBAC, quotas, persistence and audit.
- `apps/ai` (Python) is **internal only**. One codebase runs as two processes:
  `ai-api` (FastAPI) and `ai-worker` (Kafka consumer). Both use one Docker image.

The tenant ID reaches the AI service only inside a short-lived internal JWT
(from Phase 3), never in a request body.

## Alternatives considered

| Option                                   | Why not                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| Microservices per domain                 | Distributed transactions, more deploys and more failure modes, with no measured need |
| Everything in Python                     | Loses NestJS's structure for auth/RBAC-heavy business code                           |
| Everything in TypeScript                 | The ML ecosystem (sentence-transformers, rerankers, eval tools) is Python-first      |
| Separate images for ai-api and ai-worker | Duplicates heavy ML dependencies; one image with two commands is simpler             |

## Consequences

- One place enforces security, so the AI service can stay simple and stateless.
- Chat streaming takes one extra hop (NestJS proxies the SSE stream).
- Module boundaries inside each codebase must be kept by discipline and review.
- A new service needs a measured reason and its own ADR.
