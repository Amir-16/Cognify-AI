import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { type Response } from 'express';
import { SkipRateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { HealthService, type ReadinessReport } from './health.service';

/**
 * - `/health/live`: the process is running. No dependency checks, so a
 *   database outage never makes the orchestrator restart healthy containers.
 * - `/health/ready`: every dependency is reachable; 503 otherwise, so traffic
 *   is held back until the service can actually serve it.
 */
@Public()
@SkipRateLimit()
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response): Promise<ReadinessReport> {
    const report = await this.health.readiness();
    res.status(report.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return report;
  }
}
