export interface BackoffInput {
  /** The attempt that just failed, starting at 1. */
  readonly attempt: number;
  readonly baseMs: number;
  readonly capMs: number;
  /** Returns a number in [0, 1). Injected so tests are deterministic. */
  readonly random: () => number;
  /** The provider's Retry-After hint, if it sent one. */
  readonly retryAfterMs?: number | undefined;
}

/**
 * Exponential backoff with "equal jitter": half of each step is fixed and half is random.
 * Full jitter (random(0, step)) can produce a near-zero delay and retry almost immediately; equal
 * jitter guarantees every retry waits at least as long as the previous one could have, while still
 * spreading workers apart so they don't all retry at the same moment.
 *
 * The cap is applied to the final delay, not to the step before jitter. Capping the step first
 * would let the first capped attempt wait less than the one before it (step 640s -> 600s, so its
 * minimum of 300s is below the previous maximum of 320s). The cost: attempts far past the cap all
 * wait exactly the cap, without jitter.
 */
export function computeBackoffMs(input: BackoffInput): number {
  const step = input.baseMs * 2 ** (input.attempt - 1);
  const jittered = step / 2 + input.random() * (step / 2);
  const withHint = Math.max(jittered, input.retryAfterMs ?? 0);
  return Math.round(Math.min(input.capMs, withHint));
}
