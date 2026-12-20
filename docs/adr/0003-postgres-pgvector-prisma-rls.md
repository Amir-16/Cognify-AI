# 0003. Use one PostgreSQL database with pgvector, Prisma migrations and RLS

- **Status:** Accepted
- **Date:** 2026-12-20
- **Phase:** 0 (roles and extensions), 1 (schema and RLS policies)

## Context

We store relational data and vector embeddings, and every row belongs to a
tenant. A tenant leak is the worst possible bug for this product.

## Decision

- **PostgreSQL 16 + pgvector** holds both relational data and vectors.
- **Prisma owns every migration**. Python uses SQLAlchemy Core with SQL against
  the tables Prisma defines (vector columns use `Unsupported("vector(384)")`).
- **Row-Level Security** on every tenant table, keyed on `app.tenant_id`, set
  per transaction with `set_config(..., true)`.
- Three roles, created in Phase 0 by `infra/postgres/init/02-roles.sh`:
  - `cog_migrator` owns the schema and runs migrations.
  - `cog_app` is used by the apps. It is not a superuser and owns no tables, so
    RLS can't be bypassed.
  - `cog_system` has `BYPASSRLS`, only for a few audited cross-tenant jobs.
- Superuser-only extensions (`vector`, `citext`) are installed by the init script.

## Alternatives considered

| Option                                      | Why not                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| Separate vector database (Qdrant, Pinecone) | Another system to run; no joins for citations; separate tenant isolation |
| Drizzle                                     | Native pgvector and RLS support, but a smaller NestJS ecosystem          |
| Isolation in application code only          | One forgotten `WHERE` clause leaks data                                  |
| Database or schema per tenant               | Heavy operations and migrations at many tenants                          |

## Consequences

- One transaction can cover documents and their chunks.
- Every tenant query must run inside a transaction that sets `app.tenant_id`.
- Past roughly 10–50M chunks we may need partitioning or a dedicated vector store.
- Role passwords are fixed when the volume is created; `make reset` recreates them.
