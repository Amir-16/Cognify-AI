/** Quotas reset on the first day of each calendar month, UTC. One definition, used everywhere. */
export interface UsagePeriod {
  /** Inclusive. */
  start: Date;
  /** Exclusive: the first instant of the next period (when the quota resets). */
  end: Date;
  /** `YYYYMM`, used in Redis keys. */
  key: string;
}

export function periodOf(at: Date): UsagePeriod {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)),
    end: new Date(Date.UTC(year, month + 1, 1)),
    key: `${String(year)}${String(month + 1).padStart(2, '0')}`,
  };
}

/** Parses `YYYY-MM`; null if it is not a real month. */
export function parseMonth(value: string): UsagePeriod | null {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value);
  if (!match) return null;
  return periodOf(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1)));
}

export function secondsUntil(target: Date, now: Date): number {
  return Math.max(1, Math.ceil((target.getTime() - now.getTime()) / 1000));
}
