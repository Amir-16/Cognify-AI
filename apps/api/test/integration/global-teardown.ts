import { rmSync } from 'node:fs';
import { Client } from 'pg';
import { readIntEnv } from './int-env';

export default async function globalTeardown(): Promise<void> {
  const env = readIntEnv();
  if (process.env.TEST_DATABASE_URL) {
    // Shared server: drop our database. (Containers are simply discarded.)
    const admin = new Client({ connectionString: env.superuserUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${env.databaseName} WITH (FORCE)`);
    await admin.end();
  }
  rmSync(process.env.COGNIFY_INT_ENV_FILE ?? '', { force: true });
  await Promise.all((globalThis.__cognifyContainers ?? []).map((c) => c.stop()));
}
