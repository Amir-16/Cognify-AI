import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { type PrismaClient } from '../../generated/prisma/client';
import { APP_PRISMA, SYSTEM_PRISMA } from './database.tokens';
import { PostgresHealthIndicator } from './postgres.health';
import { createPrismaClient } from './prisma-client.factory';
import { SystemDatabase } from './system-database';
import { TenantDatabase } from './tenant-database';

/**
 * Exports only the two gateways. The raw Prisma clients stay private to this
 * module, so no other code can run a query outside an RLS context.
 */
@Module({
  providers: [
    {
      provide: APP_PRISMA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        createPrismaClient(config.database.url, 'cognify-api', 10),
    },
    {
      provide: SYSTEM_PRISMA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        createPrismaClient(config.database.systemUrl, 'cognify-api-system', 2),
    },
    TenantDatabase,
    SystemDatabase,
    PostgresHealthIndicator,
  ],
  exports: [TenantDatabase, SystemDatabase, PostgresHealthIndicator],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(
    @Inject(APP_PRISMA) private readonly app: PrismaClient,
    @Inject(SYSTEM_PRISMA) private readonly system: PrismaClient,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.app.$disconnect(), this.system.$disconnect()]);
  }
}
