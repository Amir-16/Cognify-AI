import { HttpStatus, Injectable } from '@nestjs/common';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import { PRICE_VERSION, isLlmEvent } from './pricing';
import { type PlanLimits, resolvePlan } from './plans';
import { parseMonth, periodOf, type UsagePeriod } from './usage-period';
import { holdings, periodTotals, QUESTION_EVENT } from './usage-queries';
import { type UsageEventDraft } from './usage-events';

export interface QuotaLine {
  used: number;
  limit: number;
}

export interface QuotaStatus {
  plan: string;
  period: { start: string; end: string };
  quotas: {
    questions: QuotaLine;
    tokens: QuotaLine;
    documents: QuotaLine;
    storageBytes: QuotaLine;
  };
}

export interface UsageSummary extends QuotaStatus {
  priceVersion: string;
  totals: {
    questions: number;
    llmInputTokens: number;
    llmOutputTokens: number;
    embeddingTokens: number;
    costMicrosUsd: number;
  };
  byType: {
    eventType: string;
    model: string;
    count: number;
    inputTokens: number;
    outputTokens: number;
    units: number;
    costMicrosUsd: number;
  }[];
  byDay: { date: string; questions: number; tokens: number; costMicrosUsd: number }[];
  byUser: {
    userId: string | null;
    name: string | null;
    questions: number;
    tokens: number;
    costMicrosUsd: number;
  }[];
}

interface DayRow {
  day: string;
  questions: number;
  tokens: bigint;
  cost: bigint;
}
interface UserRow {
  user_id: string | null;
  questions: number;
  tokens: bigint;
  cost: bigint;
}

const TOP_USERS = 10;

/** Writes usage events and reads them back for the quota banner and the admin dashboard. */
@Injectable()
export class UsageService {
  constructor(private readonly db: TenantDatabase) {}

  /** Append events inside the caller's transaction, so usage and the thing it paid for commit together. */
  async record(
    tx: Tx,
    who: { organizationId: string; userId: string | null },
    drafts: readonly UsageEventDraft[],
    context: { requestId: string | null; messageId: string | null },
  ): Promise<void> {
    if (drafts.length === 0) return;
    await tx.usageEvent.createMany({
      data: drafts.map((d) => ({
        ...d,
        organizationId: who.organizationId,
        userId: who.userId,
        requestId: context.requestId,
        messageId: context.messageId,
      })),
    });
  }

  /** Where the organization stands against its plan. Read from Postgres, like the dashboard. */
  quota(auth: TenantAuthContext, now: Date = new Date()): Promise<QuotaStatus> {
    return this.db.run(auth, (tx) => this.quotaIn(tx, auth.tenantId, periodOf(now), now));
  }

  async summary(auth: TenantAuthContext, month: string | undefined): Promise<UsageSummary> {
    const now = new Date();
    let period = periodOf(now);
    if (month !== undefined) {
      const parsed = parseMonth(month);
      if (parsed === null) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'INVALID_MONTH', 'Use a month like 2026-12.');
      }
      period = parsed;
    }
    return this.db.run(auth, async (tx) => {
      const org = auth.tenantId;
      const range = { gte: period.start, lt: period.end };
      const [quota, byTypeRows, dayRows, userRows] = await Promise.all([
        this.quotaIn(tx, org, period, now),
        tx.usageEvent.groupBy({
          by: ['eventType', 'model'],
          where: { organizationId: org, createdAt: range },
          _count: { _all: true },
          _sum: { inputTokens: true, outputTokens: true, units: true, costMicrosUsd: true },
          orderBy: [{ eventType: 'asc' }, { model: 'asc' }],
        }),
        tx.$queryRaw<DayRow[]>`
          SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                 (COUNT(*) FILTER (WHERE event_type = 'chat.question'))::int AS questions,
                 COALESCE(SUM(input_tokens + output_tokens)
                          FILTER (WHERE event_type LIKE 'llm.%'), 0)::bigint AS tokens,
                 COALESCE(SUM(cost_micros_usd), 0)::bigint AS cost
          FROM usage_events
          WHERE organization_id = ${org}::uuid
            AND created_at >= ${period.start} AND created_at < ${period.end}
          GROUP BY 1 ORDER BY 1`,
        tx.$queryRaw<UserRow[]>`
          SELECT user_id,
                 (COUNT(*) FILTER (WHERE event_type = 'chat.question'))::int AS questions,
                 COALESCE(SUM(input_tokens + output_tokens)
                          FILTER (WHERE event_type LIKE 'llm.%'), 0)::bigint AS tokens,
                 COALESCE(SUM(cost_micros_usd), 0)::bigint AS cost
          FROM usage_events
          WHERE organization_id = ${org}::uuid
            AND created_at >= ${period.start} AND created_at < ${period.end}
          GROUP BY user_id ORDER BY cost DESC, questions DESC LIMIT ${TOP_USERS}`,
      ]);

      const byType = byTypeRows.map((r) => ({
        eventType: r.eventType,
        model: r.model,
        count: r._count._all,
        inputTokens: r._sum.inputTokens ?? 0,
        outputTokens: r._sum.outputTokens ?? 0,
        units: r._sum.units ?? 0,
        costMicrosUsd: Number(r._sum.costMicrosUsd ?? 0n),
      }));

      const userIds = userRows.flatMap((r) => (r.user_id === null ? [] : [r.user_id]));
      const users =
        userIds.length === 0
          ? []
          : await tx.user.findMany({
              where: { id: { in: userIds } },
              select: { id: true, fullName: true },
            });
      const names = new Map(users.map((u) => [u.id, u.fullName]));

      return {
        ...quota,
        priceVersion: PRICE_VERSION,
        totals: {
          questions: sum(byType.filter((r) => r.eventType === QUESTION_EVENT).map((r) => r.count)),
          llmInputTokens: sum(
            byType.filter((r) => isLlmEvent(r.eventType)).map((r) => r.inputTokens),
          ),
          llmOutputTokens: sum(
            byType.filter((r) => isLlmEvent(r.eventType)).map((r) => r.outputTokens),
          ),
          embeddingTokens: sum(
            byType.filter((r) => r.eventType.startsWith('embedding.')).map((r) => r.inputTokens),
          ),
          costMicrosUsd: sum(byType.map((r) => r.costMicrosUsd)),
        },
        byType,
        byDay: dayRows.map((r) => ({
          date: r.day,
          questions: r.questions,
          tokens: Number(r.tokens),
          costMicrosUsd: Number(r.cost),
        })),
        byUser: userRows.map((r) => ({
          userId: r.user_id,
          name: r.user_id === null ? null : (names.get(r.user_id) ?? null),
          questions: r.questions,
          tokens: Number(r.tokens),
          costMicrosUsd: Number(r.cost),
        })),
      };
    });
  }

  private async quotaIn(
    tx: Tx,
    organizationId: string,
    period: UsagePeriod,
    now: Date,
  ): Promise<QuotaStatus> {
    const org = await tx.organization.findUnique({
      where: { id: organizationId },
      select: { plan: true },
    });
    const { name, limits } = resolvePlan(org?.plan ?? 'free');
    const [totals, held] = await Promise.all([
      periodTotals(tx, organizationId, period),
      holdings(tx, organizationId, now),
    ]);
    return {
      plan: name,
      period: { start: period.start.toISOString(), end: period.end.toISOString() },
      quotas: lines(limits, totals, held),
    };
  }
}

function lines(
  limits: PlanLimits,
  totals: { questions: number; tokens: number },
  held: { documents: number; storageBytes: number },
): QuotaStatus['quotas'] {
  return {
    questions: { used: totals.questions, limit: limits.questionsPerMonth },
    tokens: { used: totals.tokens, limit: limits.tokensPerMonth },
    documents: { used: held.documents, limit: limits.documents },
    storageBytes: { used: held.storageBytes, limit: limits.storageBytes },
  };
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
