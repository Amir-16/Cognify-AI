/**
 * A dependency the API needs in order to serve traffic.
 * `check()` resolves when the dependency is usable and throws otherwise.
 * Each infrastructure module ships its own indicator.
 */
export interface HealthIndicator {
  readonly name: string;
  check(): Promise<void>;
}

export const HEALTH_INDICATORS = Symbol('HEALTH_INDICATORS');
