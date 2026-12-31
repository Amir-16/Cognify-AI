import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { type RedisClientType } from 'redis';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { RateLimiter } from '../../common/rate-limit/rate-limiter';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { SystemDatabase } from '../../infrastructure/database/system-database';
import { TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import { REDIS_CLIENT } from '../../infrastructure/redis/redis.tokens';
import { type PlanLimits, resolvePlan } from './plans';
import { periodOf, secondsUntil, type UsagePeriod } from './usage-period';
import {
  holdings,
  LLM_EVENT_PREFIX,
  periodTotals,
  type PeriodTotals,
  QUESTION_EVENT,
} from './usage-queries';

export type QuotaResource = 'questions' | 'tokens' | 'documents' | 'storageBytes';

/** Counters outlive their month by a week, so a late request still finds them, then they vanish. */
const COUNTER_TTL_SECONDS = 40 * 24 * 60 * 60;

/** Add to a counter only if it exists: a missing counter is rebuilt from Postgres on next use. */
const INCR_IF_EXISTS = `
if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('INCRBY', KEYS[1], ARGV[1]) end
return -1`;
const DECR_IF_POSITIVE = `
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
if v > 0 then return redis.call('DECR', KEYS[1]) end
return v`;

export interface QuestionReservation {
  /** Give the reserved question back (the request failed before any answer was produced). */
  release(): Promise<void>;
}

const NO_RESERVATION: QuestionReservation = { release: () => Promise.resolve() };

/**
 * Plan quotas (guidelines §8.6, ADR 0011).
 *
 * - Source of truth: `usage_events` in Postgres. The dashboard reads only that.
 * - Redis holds a fast copy of this month's questions and tokens, seeded from Postgres on first
 *   use and rebuilt by `reconcile()`. Redis can lose data or drift; the worst case is a short
 *   period of wrong counts, never a wrong bill or a lost record.
 * - Questions are RESERVED atomically (INCR, then compare) before the AI is called, so
 *   concurrent requests can't all slip under the limit. Tokens are only known after the
 *   answer, so they are CHECKED before a request and ADDED after it: one request can overshoot
 *   by its own size, which is bounded by the output token cap.
 * - If Redis is down we still enforce, from Postgres, just without the atomic reservation.
 */
@Injectable()
export class QuotaService {
  private readonly logger = new Logger(QuotaService.name);

  constructor(
    private readonly db: TenantDatabase,
    private readonly systemDb: SystemDatabase,
    private readonly limiter: RateLimiter,
    @Inject(REDIS_CLIENT) private readonly redis: RedisClientType,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private counterKeys(organizationId: string, period: UsagePeriod) {
    // Tenant data in Redis is always prefixed t:{orgId}: (CLAUDE.md, tenant isolation).
    const base = `t:${organizationId}:quota:${period.key}`;
    return { questions: `${base}:questions`, tokens: `${base}:tokens` };
  }

  /**
   * Call before the AI is asked. Throws 429 when the organization is over its limits.
   * The returned reservation must be released if the request fails before producing an answer.
   */
  async reserveQuestion(
    auth: TenantAuthContext,
    now: Date = new Date(),
  ): Promise<QuestionReservation> {
    if (!this.config.usage.quotasEnabled) return NO_RESERVATION;
    const period = periodOf(now);
    const plan = await this.db.run(auth, (tx) => this.planOf(tx, auth.tenantId));
    const { limits } = resolvePlan(plan);

    await this.enforceBurst(auth.tenantId, limits);

    try {
      return await this.reserveInRedis(auth, limits, period, now);
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.logger.warn({ err, plan }, 'Redis unavailable for quotas; checking Postgres instead');
      const totals = await this.db.run(auth, (tx) => periodTotals(tx, auth.tenantId, period));
      this.assertMonthly(totals, limits, period, now);
      return NO_RESERVATION;
    }
  }

  private async reserveInRedis(
    auth: TenantAuthContext,
    limits: PlanLimits,
    period: UsagePeriod,
    now: Date,
  ): Promise<QuestionReservation> {
    if (!this.redis.isReady) throw new Error('Redis client is not ready');
    const keys = this.counterKeys(auth.tenantId, period);
    let seed: Promise<PeriodTotals> | undefined;
    const fromDatabase = (): Promise<PeriodTotals> =>
      (seed ??= this.db.run(auth, (tx) => periodTotals(tx, auth.tenantId, period)));

    const tokensUsed = await this.counter(keys.tokens, async () => (await fromDatabase()).tokens);
    if (tokensUsed >= limits.tokensPerMonth) {
      throw monthlyExceeded('tokens', limits.tokensPerMonth, tokensUsed, period, now);
    }

    await this.counter(keys.questions, async () => (await fromDatabase()).questions);
    const reserved = await this.redis.incr(keys.questions);
    if (reserved > limits.questionsPerMonth) {
      await this.decrement(keys.questions);
      throw monthlyExceeded('questions', limits.questionsPerMonth, reserved - 1, period, now);
    }
    return { release: () => this.decrement(keys.questions) };
  }

  /** Read a counter, creating it from Postgres if it does not exist yet. */
  private async counter(key: string, seed: () => Promise<number>): Promise<number> {
    const current = await this.redis.get(key);
    if (current !== null) return Number(current);
    const value = await seed();
    // NX: if a concurrent request seeded it first, keep theirs (it may already include an INCR).
    await this.redis.set(key, String(value), {
      condition: 'NX',
      expiration: { type: 'EX', value: COUNTER_TTL_SECONDS },
    });
    return value;
  }

  private async decrement(key: string): Promise<void> {
    try {
      await this.redis.eval(DECR_IF_POSITIVE, { keys: [key] });
    } catch (err) {
      this.logger.warn({ err }, 'Could not give a reserved question back; reconcile will fix it');
    }
  }

  /** Add the LLM tokens a finished request used. Best effort: Postgres already has the truth. */
  async recordTokens(
    auth: TenantAuthContext,
    tokens: number,
    now: Date = new Date(),
  ): Promise<void> {
    if (tokens <= 0 || !this.config.usage.quotasEnabled) return;
    try {
      const key = this.counterKeys(auth.tenantId, periodOf(now)).tokens;
      await this.redis.eval(INCR_IF_EXISTS, { keys: [key], arguments: [String(tokens)] });
    } catch (err) {
      this.logger.warn({ err }, 'Could not add tokens to the quota counter; reconcile will fix it');
    }
  }

  private async enforceBurst(organizationId: string, limits: PlanLimits): Promise<void> {
    try {
      const result = await this.limiter.hit(
        `t:${organizationId}:rl:chat`,
        limits.questionsPerMinute,
        60,
      );
      if (!result.allowed) {
        throw new AppError(
          HttpStatus.TOO_MANY_REQUESTS,
          'ORG_RATE_LIMITED',
          'Your organization is asking questions too quickly. Try again in a moment.',
          { 'Retry-After': String(result.retryAfterSeconds) },
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Availability first: the monthly quota and the provider limiter still apply.
      this.logger.warn({ err }, 'Per-organization rate limiter unavailable; failing open');
    }
  }

  private assertMonthly(
    totals: PeriodTotals,
    limits: PlanLimits,
    period: UsagePeriod,
    now: Date,
  ): void {
    if (totals.tokens >= limits.tokensPerMonth) {
      throw monthlyExceeded('tokens', limits.tokensPerMonth, totals.tokens, period, now);
    }
    if (totals.questions >= limits.questionsPerMonth) {
      throw monthlyExceeded('questions', limits.questionsPerMonth, totals.questions, period, now);
    }
  }

  private async planOf(tx: Tx, organizationId: string): Promise<string> {
    const org = await tx.organization.findUnique({
      where: { id: organizationId },
      select: { plan: true },
    });
    return org?.plan ?? 'free';
  }

  /**
   * Capacity quotas, checked inside the upload transaction. Computed from Postgres every time:
   * a COUNT/SUM over one organization's documents is cheap (indexed) and always exact.
   */
  async assertCanStore(
    tx: Tx,
    auth: TenantAuthContext,
    incomingBytes: number,
    now: Date = new Date(),
  ): Promise<void> {
    if (!this.config.usage.quotasEnabled) return;
    const { limits } = resolvePlan(await this.planOf(tx, auth.tenantId));
    const held = await holdings(tx, auth.tenantId, now);
    if (held.documents + 1 > limits.documents) {
      throw capacityExceeded('documents', limits.documents, held.documents);
    }
    if (held.storageBytes + incomingBytes > limits.storageBytes) {
      throw capacityExceeded('storageBytes', limits.storageBytes, held.storageBytes);
    }
  }

  /**
   * Rebuilds this month's Redis counters from Postgres for every organization (runs as the
   * system role because it is not acting for one tenant; purpose named per ADR 0007).
   * Counters of organizations with no events this month are deleted, so leaked reservations
   * (a crash between reserve and save) cannot linger. Returns how many organizations it set.
   */
  async reconcile(now: Date = new Date()): Promise<number> {
    const period = periodOf(now);
    const rows = await this.systemDb.run('usage.reconcile', (tx) =>
      tx.usageEvent.groupBy({
        by: ['organizationId', 'eventType'],
        where: {
          createdAt: { gte: period.start, lt: period.end },
          OR: [{ eventType: QUESTION_EVENT }, { eventType: { startsWith: LLM_EVENT_PREFIX } }],
        },
        _count: { _all: true },
        _sum: { inputTokens: true, outputTokens: true },
      }),
    );

    const perOrg = new Map<string, PeriodTotals>();
    for (const row of rows) {
      const totals = perOrg.get(row.organizationId) ?? { questions: 0, tokens: 0 };
      if (row.eventType === QUESTION_EVENT) totals.questions += row._count._all;
      else totals.tokens += (row._sum.inputTokens ?? 0) + (row._sum.outputTokens ?? 0);
      perOrg.set(row.organizationId, totals);
    }

    const expiry = { expiration: { type: 'EX', value: COUNTER_TTL_SECONDS } } as const;
    for (const [organizationId, totals] of perOrg) {
      const keys = this.counterKeys(organizationId, period);
      await this.redis.set(keys.questions, String(totals.questions), expiry);
      await this.redis.set(keys.tokens, String(totals.tokens), expiry);
    }

    for await (const found of this.redis.scanIterator({
      MATCH: `t:*:quota:${period.key}:*`,
      COUNT: 200,
    })) {
      for (const key of Array.isArray(found) ? found : [found]) {
        const organizationId = key.split(':')[1];
        if (organizationId !== undefined && !perOrg.has(organizationId)) await this.redis.del(key);
      }
    }
    return perOrg.size;
  }
}

const RESOURCE_NAMES: Record<QuotaResource, string> = {
  questions: 'questions',
  tokens: 'AI tokens',
  documents: 'documents',
  storageBytes: 'storage',
};

function monthlyExceeded(
  resource: 'questions' | 'tokens',
  limit: number,
  used: number,
  period: UsagePeriod,
  now: Date,
): AppError {
  const retryAfter = secondsUntil(period.end, now);
  return new AppError(
    HttpStatus.TOO_MANY_REQUESTS,
    'QUOTA_EXCEEDED',
    `Your organization has used all of its monthly ${RESOURCE_NAMES[resource]} ` +
      `(${String(limit)}). The quota resets on ${period.end.toISOString().slice(0, 10)} (UTC).`,
    { 'Retry-After': String(retryAfter) },
    { resource, limit, used, resetsAt: period.end.toISOString() },
  );
}

function capacityExceeded(
  resource: 'documents' | 'storageBytes',
  limit: number,
  used: number,
): AppError {
  const what =
    resource === 'documents'
      ? `${String(limit)} documents`
      : `${String(Math.round(limit / (1024 * 1024)))} MB of storage`;
  return new AppError(
    HttpStatus.FORBIDDEN,
    'QUOTA_EXCEEDED',
    `Your plan includes ${what} and your organization has reached that limit. ` +
      'Delete some documents or upgrade your plan.',
    undefined,
    { resource, limit, used },
  );
}
