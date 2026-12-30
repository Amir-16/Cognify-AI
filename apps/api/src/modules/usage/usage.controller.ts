import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import { type QuotaStatus, UsageService, type UsageSummary } from './usage.service';

const summarySchema = z.strictObject({
  /** `YYYY-MM`; defaults to the current month. Validated again by the service. */
  month: z.string().max(7).optional(),
});

@Controller('usage')
export class UsageController {
  constructor(private readonly usage: UsageService) {}

  /** Admins and owners: totals, cost, per-day and per-user breakdown for one month. */
  @Get('summary')
  @RequirePermission(Permission.UsageRead)
  summary(
    @TenantAuth() auth: TenantAuthContext,
    @Query(new ZodValidationPipe(summarySchema)) query: z.infer<typeof summarySchema>,
  ): Promise<UsageSummary> {
    return this.usage.summary(auth, query.month);
  }

  /** Every member: how much of the plan is left (drives the "quota almost used" hint). */
  @Get('quota')
  @RequirePermission(Permission.ChatUse)
  quota(@TenantAuth() auth: TenantAuthContext): Promise<QuotaStatus> {
    return this.usage.quota(auth);
  }
}
