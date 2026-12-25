import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Connection details produced by global-setup, read by every suite. */
export interface IntEnv {
  databaseName: string;
  superuserUrl: string;
  migratorUrl: string;
  appUrl: string;
  systemUrl: string;
  redisUrl: string;
}

// globalSetup runs in a different context from the suites, so it hands the
// details over through a file rather than globals.
export const INT_ENV_FILE = path.join(tmpdir(), `cognify-int-env-${String(process.ppid)}.json`);

export function readIntEnv(): IntEnv {
  const file = process.env.COGNIFY_INT_ENV_FILE ?? INT_ENV_FILE;
  return JSON.parse(readFileSync(file, 'utf8')) as IntEnv;
}

/** Replaces the user/password/database parts of a Postgres URL. */
export function withCredentials(
  url: string,
  user: string,
  password: string,
  database?: string,
): string {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  if (database !== undefined) parsed.pathname = `/${database}`;
  return parsed.toString();
}
