import { Logger } from '@nestjs/common';
import { type AppConfig } from '../../config/env';
import { type HealthIndicator } from './health-indicator';
import { HealthService } from './health.service';

const config = { health: { timeoutMs: 50 } } as AppConfig;

const indicator = (name: string, check: () => Promise<void>): HealthIndicator => ({ name, check });
const up = (name: string) => indicator(name, () => Promise.resolve());
const down = (name: string) => indicator(name, () => Promise.reject(new Error('refused')));
const hanging = (name: string) => indicator(name, () => new Promise<void>(() => undefined));

describe('HealthService.readiness', () => {
  // Failing checks log warnings by design; keep test output readable.
  beforeAll(() => {
    Logger.overrideLogger(false);
  });

  it('is ok when every dependency is up', async () => {
    const report = await new HealthService([up('postgres'), up('redis')], config).readiness();

    expect(report.status).toBe('ok');
    expect(report.checks.postgres?.status).toBe('up');
    expect(report.checks.redis?.status).toBe('up');
  });

  it('reports error and marks the failing dependency down', async () => {
    const report = await new HealthService([up('postgres'), down('kafka')], config).readiness();

    expect(report.status).toBe('error');
    expect(report.checks.postgres?.status).toBe('up');
    expect(report.checks.kafka?.status).toBe('down');
  });

  it('treats a dependency that never answers as down after the timeout', async () => {
    const report = await new HealthService([hanging('storage')], config).readiness();

    expect(report.checks.storage?.status).toBe('down');
    expect(report.checks.storage?.latencyMs).toBeGreaterThanOrEqual(40);
  });
});
