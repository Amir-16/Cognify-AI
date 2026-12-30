/**
 * What each plan includes. Plans are code, not database rows: a limit change is a reviewed,
 * versioned commit, and a typo can't give one customer unlimited usage. The organization's
 * `plan` column only picks a row from this table (unknown values fall back to `free`).
 *
 * Numbers are starting points for a free-tier-backed product (the Gemini free tier is the
 * real ceiling today). Tune them with the usage dashboard once real traffic exists.
 */
export interface PlanLimits {
  /** Chat questions per calendar month (UTC). A question is one user turn, including Retry. */
  questionsPerMonth: number;
  /** LLM tokens (input + output) per calendar month. Local embedding/rerank are not counted. */
  tokensPerMonth: number;
  /** Documents that are not deleted. */
  documents: number;
  storageBytes: number;
  /** Burst control per organization, on top of the per-IP limit. */
  questionsPerMinute: number;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const PLANS = {
  free: {
    questionsPerMonth: 300,
    tokensPerMonth: 500_000,
    documents: 25,
    storageBytes: 100 * MB,
    questionsPerMinute: 10,
  },
  pro: {
    questionsPerMonth: 5_000,
    tokensPerMonth: 10_000_000,
    documents: 500,
    storageBytes: 5 * GB,
    questionsPerMinute: 60,
  },
} as const satisfies Record<string, PlanLimits>;

export type PlanName = keyof typeof PLANS;

export function resolvePlan(plan: string): { name: PlanName; limits: PlanLimits } {
  const name: PlanName = Object.hasOwn(PLANS, plan) ? (plan as PlanName) : 'free';
  return { name, limits: PLANS[name] };
}
