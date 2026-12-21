import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { INT_ENV_FILE, type IntEnv, withCredentials } from './int-env';

const ROLES_SQL = path.resolve(__dirname, '../../../../infra/postgres/sql/roles.sql');
const API_DIR = path.resolve(__dirname, '../..');

interface Stoppable {
  stop(): Promise<unknown>;
}
declare global {
  var __cognifyContainers: Stoppable[] | undefined;
}

async function startPostgres(): Promise<string> {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.7-pg16-bookworm').start();
  (globalThis.__cognifyContainers ??= []).push(container);
  return container.getConnectionUri();
}

async function startRedis(): Promise<string> {
  if (process.env.TEST_REDIS_URL) return process.env.TEST_REDIS_URL;
  const { RedisContainer } = await import('@testcontainers/redis');
  const container = await new RedisContainer('redis:8.12.2-alpine').start();
  (globalThis.__cognifyContainers ??= []).push(container);
  return container.getConnectionUrl();
}

/**
 * Creates a fresh database with the same roles, grants and migrations as
 * production, so the tests exercise the real RLS policies as cog_app.
 */
export default async function globalSetup(): Promise<void> {
  const [superuserUrl, redisUrl] = await Promise.all([startPostgres(), startRedis()]);
  const databaseName = `cognify_int_${randomBytes(4).toString('hex')}`;
  const pw = {
    migrator: randomBytes(12).toString('hex'),
    app: randomBytes(12).toString('hex'),
    system: randomBytes(12).toString('hex'),
  };

  const admin = new Client({ connectionString: superuserUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${databaseName}`);
  await admin.end();

  const db = new Client({ connectionString: withDatabase(superuserUrl, databaseName) });
  await db.connect();
  await db.query(
    `SELECT set_config('cognify.migrator_password', $1, false),
                         set_config('cognify.app_password', $2, false),
                         set_config('cognify.system_password', $3, false)`,
    [pw.migrator, pw.app, pw.system],
  );
  // cog_migrator is not a superuser, so extensions are created here, as in
  // infra/postgres/init/01-extensions.sql for the real database.
  await db.query('CREATE EXTENSION IF NOT EXISTS vector');
  await db.query(readFileSync(ROLES_SQL, 'utf8'));
  // Roles are cluster-wide and may already exist (shared dev server): sync passwords.
  for (const [role, password] of [
    ['cog_migrator', pw.migrator],
    ['cog_app', pw.app],
    ['cog_system', pw.system],
  ] as const) {
    await db.query(`ALTER ROLE ${role} PASSWORD '${password}'`);
  }
  await db.end();

  const migratorUrl = withCredentials(superuserUrl, 'cog_migrator', pw.migrator, databaseName);
  execFileSync(path.join(API_DIR, 'node_modules/.bin/prisma'), ['migrate', 'deploy'], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_MIGRATOR_URL: migratorUrl },
    stdio: 'pipe',
  });

  const env: IntEnv = {
    databaseName,
    superuserUrl,
    migratorUrl,
    appUrl: withCredentials(superuserUrl, 'cog_app', pw.app, databaseName),
    systemUrl: withCredentials(superuserUrl, 'cog_system', pw.system, databaseName),
    redisUrl,
  };
  writeFileSync(INT_ENV_FILE, JSON.stringify(env), { mode: 0o600 });
  process.env.COGNIFY_INT_ENV_FILE = INT_ENV_FILE;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}
