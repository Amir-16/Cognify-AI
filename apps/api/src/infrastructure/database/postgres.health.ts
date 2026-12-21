import { Injectable } from '@nestjs/common';
import { type HealthIndicator } from '../../modules/health/health-indicator';
import { TenantDatabase } from './tenant-database';

@Injectable()
export class PostgresHealthIndicator implements HealthIndicator {
  readonly name = 'postgres';

  constructor(private readonly db: TenantDatabase) {}

  async check(): Promise<void> {
    await this.db.ping();
  }
}
