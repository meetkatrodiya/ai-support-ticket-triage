export type BreakerState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  /** Consecutive provider failures that open the breaker. */
  readonly failureThreshold: number;
  /** How long to stop claiming before sending one probe. */
  readonly cooldownMs: number;
  readonly now?: () => number;
}

/**
 * Stops a worker from claiming tickets while the provider is down. Without it, every ticket would
 * burn through its retry budget during an outage and end up `failed`; with it, tickets simply stay
 * queued and keep their attempts until the provider recovers.
 *
 * closed --(N failures in a row)--> open --(cool-down)--> half_open --(probe ok)--> closed
 *                                    ^------------------(probe fails)----'
 *
 * One breaker per worker process, shared by its slots. Every `canClaim() === true` must be followed
 * by exactly one of recordSuccess / recordFailure / recordNoCall.
 */
export class CircuitBreaker {
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;
  private current: BreakerState = 'closed';
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  get state(): BreakerState {
    return this.current;
  }

  canClaim(): boolean {
    if (this.current === 'closed') return true;
    if (this.current === 'open') {
      if (this.now() - this.openedAt < this.options.cooldownMs) return false;
      this.current = 'half_open';
    }
    // half_open: let a single probe through.
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  /** The provider answered (even with invalid output: that's the model, not an outage). */
  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.current = 'closed';
  }

  /** Timeout, rate limit, overload, 5xx or network error. */
  recordFailure(): void {
    this.probeInFlight = false;
    this.consecutiveFailures += 1;
    if (this.current === 'half_open' || this.consecutiveFailures >= this.options.failureThreshold) {
      this.current = 'open';
      this.openedAt = this.now();
    }
  }

  /** The claim made no provider call (nothing to claim, or a cache hit): hand the probe back. */
  recordNoCall(): void {
    this.probeInFlight = false;
  }
}
