import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { QuotaService } from './quota.service';

const FIRST_RUN_DELAY_MS = 15_000;

/**
 * Rebuilds the Redis quota counters from Postgres on a schedule (default: daily), plus once
 * shortly after start-up, so a restart never leaves drift for a whole day. Safe to run on
 * several replicas: every run writes the same numbers.
 */
@Injectable()
export class UsageReconciler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(UsageReconciler.name);
  private first: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly quota: QuotaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.workers.enabled) return;
    this.first = setTimeout(() => void this.run(), FIRST_RUN_DELAY_MS);
    this.timer = setInterval(() => void this.run(), this.config.usage.reconcileIntervalMs);
    // Never keep the process alive just for housekeeping.
    this.first.unref();
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<void> {
    try {
      const organizations = await this.quota.reconcile();
      this.logger.log({ organizations }, 'Quota counters reconciled from Postgres');
    } catch (err) {
      this.logger.warn({ err }, 'Quota reconciliation failed; will retry on the next run');
    }
  }
}
