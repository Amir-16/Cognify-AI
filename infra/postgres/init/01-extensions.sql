-- Runs once, as the superuser, when the Postgres volume is first created.
-- Extensions need superuser rights, so they are installed here rather than in
-- Prisma migrations (which run as the non-superuser cog_migrator).
CREATE EXTENSION IF NOT EXISTS vector;   -- pgvector: embeddings + HNSW index
CREATE EXTENSION IF NOT EXISTS citext;   -- case-insensitive emails and slugs
