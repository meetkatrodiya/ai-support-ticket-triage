import { describe, expect, it } from 'vitest';
import { computeBackoffMs } from '../../src/worker/backoff.ts';

const base = { baseMs: 10_000, capMs: 600_000 };

describe('computeBackoffMs (exponential, equal jitter)', () => {
  it('waits between half and all of the exponential step', () => {
    expect(computeBackoffMs({ ...base, attempt: 1, random: () => 0 })).toBe(5_000);
    expect(computeBackoffMs({ ...base, attempt: 1, random: () => 0.999999 })).toBe(10_000);
    expect(computeBackoffMs({ ...base, attempt: 3, random: () => 0 })).toBe(20_000);
    expect(computeBackoffMs({ ...base, attempt: 3, random: () => 0.5 })).toBe(30_000);
  });

  it('never waits less than the previous attempt could, whatever the jitter', () => {
    for (let attempt = 1; attempt < 12; attempt++) {
      const longestThis = computeBackoffMs({ ...base, attempt, random: () => 0.999999 });
      const shortestNext = computeBackoffMs({ ...base, attempt: attempt + 1, random: () => 0 });
      expect(shortestNext).toBeGreaterThanOrEqual(longestThis);
    }
  });

  it('is capped', () => {
    const delay = computeBackoffMs({ ...base, attempt: 30, random: () => 0.999999 });
    expect(delay).toBeLessThanOrEqual(600_000);
    expect(delay).toBeGreaterThanOrEqual(300_000);
  });

  it('waits at least as long as the provider asked with Retry-After', () => {
    expect(computeBackoffMs({ ...base, attempt: 1, random: () => 0, retryAfterMs: 30_000 })).toBe(
      30_000,
    );
  });

  it('caps a Retry-After hint that is longer than the cap', () => {
    expect(
      computeBackoffMs({ ...base, attempt: 1, random: () => 0, retryAfterMs: 3_600_000 }),
    ).toBe(600_000);
  });
});
