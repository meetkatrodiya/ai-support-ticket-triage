export type BreakerState = 'closed' | 'open' | 'half_open';

/** Proof that a slot was allowed to claim. Results are reported with it. */
export interface BreakerPermit {
  /** True for the single trial claim allowed after the cool-down. */
  readonly probe: boolean;
}

export interface CircuitBreakerOptions {
  /** Consecutive provider failures that open the breaker. */
  readonly failureThreshold: number;
  /** How long to stop claiming before sending one probe. */
  readonly cooldownMs: number;
  readonly now?: () => number;
}

const NORMAL: BreakerPermit = Object.freeze({ probe: false });

/**
 * Stops a worker from claiming tickets while the provider is down. Without it, every ticket would
 * burn through its retry budget during an outage and end up `failed`; with it, tickets simply stay
 * queued and keep their attempts until the provider recovers.
 *
 * closed --(N failures in a row)--> open --(cool-down)--> half_open --(probe ok)--> closed
 *                                    ^------------------(probe fails)----'
 *
 * One breaker per worker process, shared by its slots. Each `canClaim()` permit must be followed by
 * exactly one of recordSuccess / recordFailure / recordNoCall with that permit. While the breaker is
 * not closed, only the probe's result counts: slots that were already working when it opened report
 * stale results, which must not hand the probe back or close the breaker.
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

  /** A permit to claim one ticket, or null while the breaker is holding claims back. */
  canClaim(): BreakerPermit | null {
    if (this.current === 'closed') return NORMAL;
    if (this.current === 'open') {
      if (this.now() - this.openedAt < this.options.cooldownMs) return null;
      this.current = 'half_open';
    }
    if (this.probeInFlight) return null;
    this.probeInFlight = true;
    return { probe: true };
  }

  /** The provider answered (even with invalid output: that's the model, not an outage). */
  recordSuccess(permit: BreakerPermit): void {
    if (this.isStale(permit)) return;
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.current = 'closed';
  }

  /** Timeout, rate limit, overload, 5xx, network or account error. */
  recordFailure(permit: BreakerPermit): void {
    if (this.isStale(permit)) return;
    this.probeInFlight = false;
    this.consecutiveFailures += 1;
    if (permit.probe || this.consecutiveFailures >= this.options.failureThreshold) {
      this.current = 'open';
      this.openedAt = this.now();
    }
  }

  /** The claim made no provider call (nothing to claim, or a cache hit): hand the probe back. */
  recordNoCall(permit: BreakerPermit): void {
    if (this.isStale(permit)) return;
    if (permit.probe) this.probeInFlight = false;
  }

  /** A non-probe result arriving after the breaker left the closed state. */
  private isStale(permit: BreakerPermit): boolean {
    return !permit.probe && this.current !== 'closed';
  }
}
