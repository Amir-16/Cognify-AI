import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { PG_POOL } from './database.tokens';
import { PostgresHealthIndicator } from './postgres.health';

/**
 * Shared PostgreSQL connection pool. Phase 1 adds Prisma (with the pg driver
 * adapter) and the tenant-scoped client on top of this.
 */
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new Pool({
          connectionString: config.database.url,
          max: 10,
          connectionTimeoutMillis: 5_000,
          idleTimeoutMillis: 30_000,
          // Kill runaway queries instead of letting them hold connections.
          statement_timeout: 15_000,
          application_name: 'cognify-api',
        }),
    },
    PostgresHealthIndicator,
  ],
  exports: [PG_POOL, PostgresHealthIndicator],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
