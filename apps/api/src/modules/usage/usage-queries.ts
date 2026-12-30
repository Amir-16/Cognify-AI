import { DocumentStatus } from '../../generated/prisma/enums';
import { type Tx } from '../../infrastructure/database/tenant-database';
import { type UsagePeriod } from './usage-period';

/** One definition of "what counts", shared by enforcement, reconciliation and the dashboard. */
export const QUESTION_EVENT = 'chat.question';
export const LLM_EVENT_PREFIX = 'llm.';

export interface PeriodTotals {
  questions: number;
  /** LLM input + output tokens. */
  tokens: number;
}

/** Postgres is the source of truth: Redis counters are rebuilt from exactly this. */
export async function periodTotals(
  tx: Tx,
  organizationId: string,
  period: UsagePeriod,
): Promise<PeriodTotals> {
  const range = { gte: period.start, lt: period.end };
  const [questions, tokens] = await Promise.all([
    tx.usageEvent.count({
      where: { organizationId, eventType: QUESTION_EVENT, createdAt: range },
    }),
    tx.usageEvent.aggregate({
      where: { organizationId, eventType: { startsWith: LLM_EVENT_PREFIX }, createdAt: range },
      _sum: { inputTokens: true, outputTokens: true },
    }),
  ]);
  return {
    questions,
    tokens: (tokens._sum.inputTokens ?? 0) + (tokens._sum.outputTokens ?? 0),
  };
}

export interface Holdings {
  documents: number;
  storageBytes: number;
}

/**
 * Documents and bytes the organization currently holds. A pending upload that was never
 * confirmed stops counting after an hour (abandoned uploads must not lock people out; the
 * cleanup job for them is a known gap), but a fresh one counts: its bytes are about to land.
 */
export async function holdings(tx: Tx, organizationId: string, now: Date): Promise<Holdings> {
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const result = await tx.document.aggregate({
    where: {
      organizationId,
      deletedAt: null,
      OR: [
        { status: { not: DocumentStatus.PENDING_UPLOAD } },
        { createdAt: { gte: oneHourAgo } },
      ],
    },
    _count: { _all: true },
    _sum: { sizeBytes: true },
  });
  return { documents: result._count._all, storageBytes: result._sum.sizeBytes ?? 0 };
}
