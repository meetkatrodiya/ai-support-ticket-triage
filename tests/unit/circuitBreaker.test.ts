import { describe, expect, it } from 'vitest';
import { CircuitBreaker, type BreakerPermit } from '../../src/worker/circuitBreaker.ts';

function setup() {
  let now = 0;
  const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1_000, now: () => now });
  /** Claims a permit and immediately reports a provider failure with it. */
  const fail = (): void => {
    breaker.recordFailure(take());
  };
  const take = (): BreakerPermit => {
    const permit = breaker.canClaim();
    if (!permit) throw new Error('expected a permit');
    return permit;
  };
  const open = () => {
    for (let i = 0; i < 3; i++) fail();
  };
  return { breaker, take, fail, open, advance: (ms: number) => (now += ms) };
}

describe('CircuitBreaker', () => {
  it('allows claiming while closed', () => {
    expect(setup().breaker.canClaim()).not.toBeNull();
  });

  it('opens after the threshold of consecutive provider failures and stops claiming', () => {
    const { breaker, fail } = setup();
    fail();
    fail();
    expect(breaker.canClaim()).not.toBeNull();
    fail();
    expect(breaker.state).toBe('open');
    expect(breaker.canClaim()).toBeNull();
  });

  it('only counts failures in a row: a success resets the count', () => {
    const { breaker, take, fail } = setup();
    fail();
    fail();
    breaker.recordSuccess(take());
    fail();
    fail();
    expect(breaker.state).toBe('closed');
  });

  it('after the cool-down, lets exactly one probe through', () => {
    const { breaker, open, advance } = setup();
    open();
    advance(999);
    expect(breaker.canClaim()).toBeNull();
    advance(1);
    expect(breaker.canClaim()).toMatchObject({ probe: true });
    expect(breaker.state).toBe('half_open');
    expect(breaker.canClaim()).toBeNull();
  });

  it('closes when the probe succeeds', () => {
    const { breaker, take, open, advance } = setup();
    open();
    advance(1_000);
    breaker.recordSuccess(take());
    expect(breaker.state).toBe('closed');
    expect(breaker.canClaim()).not.toBeNull();
  });

  it('hands the probe back when the probe slot made no provider call, so it cannot get stuck', () => {
    const { breaker, take, open, advance } = setup();
    open();
    advance(1_000);
    breaker.recordNoCall(take()); // e.g. nothing to claim, or a cache hit
    expect(breaker.state).toBe('half_open');
    expect(breaker.canClaim()).toMatchObject({ probe: true });
  });

  it('reopens for another cool-down when the probe fails', () => {
    const { breaker, take, open, advance } = setup();
    open();
    advance(1_000);
    breaker.recordFailure(take());
    expect(breaker.state).toBe('open');
    advance(500);
    expect(breaker.canClaim()).toBeNull();
    advance(500);
    expect(breaker.canClaim()).toMatchObject({ probe: true });
  });

  it('ignores results from slots that started before the breaker opened', () => {
    const { breaker, take, open, advance } = setup();
    const staleA = take(); // these slots were mid-ticket when the breaker opened
    const staleB = take();
    open();
    advance(1_000);
    expect(breaker.canClaim()).toMatchObject({ probe: true }); // the real probe is now in flight

    breaker.recordNoCall(staleA); // must not hand the probe back: no second probe allowed
    expect(breaker.canClaim()).toBeNull();
    breaker.recordSuccess(staleB); // must not close the breaker: only the probe decides
    expect(breaker.state).toBe('half_open');
  });
});
