import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * In local development, load the monorepo's root `.env` file.
 * Variables already set in the environment win (Node never overrides them),
 * so Docker / CI configuration always takes precedence. In containers the
 * file does not exist and this is a no-op.
 */
export function loadLocalEnv(cwd: string = process.cwd()): void {
  const envPath = resolve(cwd, '../../.env');
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}
