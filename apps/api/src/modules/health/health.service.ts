import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { HEALTH_INDICATORS, type HealthIndicator } from './health-indicator';

export type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  status: 'ok' | 'error';
  checks: Record<string, { status: CheckStatus; latencyMs: number }>;
}

export class HealthCheckTimeoutError extends Error {
  constructor(name: string, timeoutMs: number) {
    super(`${name} did not respond within ${timeoutMs}ms`);
    this.name = 'HealthCheckTimeoutError';
  }
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, name: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new HealthCheckTimeoutError(name, timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    @Inject(HEALTH_INDICATORS) private readonly indicators: HealthIndicator[],
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Runs every dependency check in parallel, each with its own timeout,
   * so one slow dependency cannot hang the probe.
   * The response lists only up/down per dependency; error details go to the
   * logs because this endpoint is reachable without authentication.
   */
  async readiness(): Promise<ReadinessReport> {
    const entries = await Promise.all(
      this.indicators.map(async (indicator) => {
        const started = performance.now();
        let status: CheckStatus = 'up';
        try {
          await withTimeout(indicator.check(), this.config.health.timeoutMs, indicator.name);
        } catch (err) {
          status = 'down';
          this.logger.warn({ err, check: indicator.name }, 'Readiness check failed');
        }
        const latencyMs = Math.round(performance.now() - started);
        return [indicator.name, { status, latencyMs }] as const;
      }),
    );

    const checks = Object.fromEntries(entries);
    const allUp = entries.every(([, result]) => result.status === 'up');
    return { status: allUp ? 'ok' : 'error', checks };
  }
}
