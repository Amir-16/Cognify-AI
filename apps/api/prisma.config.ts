import { existsSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'prisma/config';

// Local development: read the monorepo's root .env (real env vars still win).
const rootEnv = path.resolve(import.meta.dirname, '../../.env');
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Migrations run as cog_migrator, the schema owner, never as the app role.
  datasource: { url: process.env.DATABASE_MIGRATOR_URL ?? '' },
});
