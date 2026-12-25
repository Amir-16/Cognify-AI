/**
 * Integration tests: real Postgres (RLS, roles, migrations) and real Redis.
 * Uses TEST_DATABASE_URL (a superuser URL) and TEST_REDIS_URL when set,
 * otherwise starts throwaway containers with Testcontainers (needs Docker).
 *   pnpm --filter @cognify/api test:int
 */
/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  rootDir: '.',
  roots: ['<rootDir>/test/integration'],
  testRegex: '.*\\.int-spec\\.ts$',
  moduleFileExtensions: ['ts', 'js', 'json'],
  // The generated Prisma client imports its own files as './x.js'; map them to the .ts sources.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  globalSetup: '<rootDir>/test/integration/global-setup.ts',
  globalTeardown: '<rootDir>/test/integration/global-teardown.ts',
  testTimeout: 30_000,
};
