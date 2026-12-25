import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';

/** One pooled Prisma client. Each process creates exactly two (app and system). */
export function createPrismaClient(
  connectionString: string,
  applicationName: string,
  maxConnections: number,
): PrismaClient {
  const adapter = new PrismaPg({
    connectionString,
    max: maxConnections,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // Kill runaway queries instead of letting them hold connections.
    statement_timeout: 15_000,
    application_name: applicationName,
  });
  return new PrismaClient({ adapter });
}
