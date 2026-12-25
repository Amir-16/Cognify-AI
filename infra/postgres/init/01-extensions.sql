-- Runs once, as the superuser, when the Postgres volume is first created.
-- pgvector needs superuser rights to install, so it is created here rather
-- than in Prisma migrations (which run as the non-superuser cog_migrator).
CREATE EXTENSION IF NOT EXISTS vector;   -- embeddings + HNSW index (from Phase 2)
