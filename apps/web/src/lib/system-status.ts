import { z } from 'zod';

const readinessSchema = z.object({
  status: z.enum(['ok', 'error']),
  checks: z.record(z.string(), z.object({ status: z.enum(['up', 'down']) })),
});

export type SystemStatus =
  | { reachable: true; healthy: boolean; checks: { name: string; up: boolean }[] }
  | { reachable: false };

/**
 * Asks the API whether its dependencies are ready. The response is validated
 * rather than trusted, and any failure (timeout, bad JSON) means "unreachable".
 * A 503 still carries a valid body, so it is parsed, not treated as an error.
 */
export async function getSystemStatus(
  apiBaseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SystemStatus> {
  try {
    const res = await fetchImpl(new URL('/health/ready', apiBaseUrl), {
      cache: 'no-store',
      signal: AbortSignal.timeout(3_000),
    });
    const parsed = readinessSchema.safeParse(await res.json());
    if (!parsed.success) return { reachable: false };

    return {
      reachable: true,
      healthy: parsed.data.status === 'ok',
      checks: Object.entries(parsed.data.checks).map(([name, check]) => ({
        name,
        up: check.status === 'up',
      })),
    };
  } catch {
    return { reachable: false };
  }
}
