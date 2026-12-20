import { Inject, Injectable } from '@nestjs/common';
import { type Pool } from 'pg';
import { type HealthIndicator } from '../../modules/health/health-indicator';
import { PG_POOL } from './database.tokens';

@Injectable()
export class PostgresHealthIndicator implements HealthIndicator {
  readonly name = 'postgres';

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async check(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
}
