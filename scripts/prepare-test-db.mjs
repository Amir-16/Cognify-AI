#!/usr/bin/env node
// Creates a throwaway database with the REAL roles, extensions and Prisma migrations,
// for integration tests that run outside Jest (e.g. the Python worker's repository tests).
//
//   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres node scripts/prepare-test-db.mjs
//
// Prints shell `export` lines:  eval "$(node scripts/prepare-test-db.mjs)"
// TEST_DATABASE_URL must be a SUPERUSER url on a disposable server, never a shared one.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const apiDir = path.join(root, 'apps/api');
const { Client } = createRequire(path.join(apiDir, 'package.json'))('pg');

const superuserUrl = process.env.TEST_DATABASE_URL;
if (!superuserUrl) {
  console.error('Set TEST_DATABASE_URL to a superuser connection URL of a disposable Postgres.');
  process.exit(1);
}
const withAuth = (url, user, password, database) => {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
};
const withDatabase = (url, database) => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

const database = `cognify_test_${randomBytes(4).toString('hex')}`;
const pw = Object.fromEntries(
  ['migrator', 'app', 'system'].map((r) => [r, randomBytes(12).toString('hex')]),
);

const admin = new Client({ connectionString: superuserUrl });
await admin.connect();
await admin.query(`CREATE DATABASE ${database}`);
await admin.end();

const db = new Client({ connectionString: withDatabase(superuserUrl, database) });
await db.connect();
await db.query(
  `SELECT set_config('cognify.migrator_password', $1, false),
          set_config('cognify.app_password', $2, false),
          set_config('cognify.system_password', $3, false)`,
  [pw.migrator, pw.app, pw.system],
);
await db.query('CREATE EXTENSION IF NOT EXISTS vector');
await db.query(readFileSync(path.join(root, 'infra/postgres/sql/roles.sql'), 'utf8'));
for (const [role, password] of [
  ['cog_migrator', pw.migrator],
  ['cog_app', pw.app],
  ['cog_system', pw.system],
]) {
  await db.query(`ALTER ROLE ${role} PASSWORD '${password}'`); // roles are cluster-wide: sync passwords
}
await db.end();

execFileSync(path.join(apiDir, 'node_modules/.bin/prisma'), ['migrate', 'deploy'], {
  cwd: apiDir,
  env: {
    ...process.env,
    DATABASE_MIGRATOR_URL: withAuth(superuserUrl, 'cog_migrator', pw.migrator, database),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

console.log(
  `export COGNIFY_TEST_DB_APP_URL='${withAuth(superuserUrl, 'cog_app', pw.app, database)}'`,
);
console.log(
  `export COGNIFY_TEST_DB_SYSTEM_URL='${withAuth(superuserUrl, 'cog_system', pw.system, database)}'`,
);
console.log(`export COGNIFY_TEST_DB_NAME='${database}'`);
