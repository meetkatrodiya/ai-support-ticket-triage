import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/worker/circuitBreaker.ts';

function setup() {
  let now = 0;
  const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1_000, now: () => now });
  return { breaker, advance: (ms: number) => (now += ms) };
}

describe('CircuitBreaker', () => {
  it('allows claiming while closed', () => {
    expect(setup().breaker.canClaim()).toBe(true);
  });

  it('opens after the threshold of consecutive provider failures and stops claiming', () => {
    const { breaker } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.canClaim()).toBe(true);
    breaker.recordFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.canClaim()).toBe(false);
  });

  it('only counts failures in a row: a success resets the count', () => {
    const { breaker } = setup();
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.state).toBe('closed');
  });

  it('after the cool-down, lets exactly one probe through', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(999);
    expect(breaker.canClaim()).toBe(false);
    advance(1);
    expect(breaker.canClaim()).toBe(true);
    expect(breaker.state).toBe('half_open');
    expect(breaker.canClaim()).toBe(false);
  });

  it('closes when the probe succeeds', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1_000);
    breaker.canClaim();
    breaker.recordSuccess();
    expect(breaker.state).toBe('closed');
    expect(breaker.canClaim()).toBe(true);
  });

  it('hands the probe back when the probe slot made no provider call, so it cannot get stuck', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1_000);
    expect(breaker.canClaim()).toBe(true);
    breaker.recordNoCall(); // e.g. nothing to claim, or a cache hit
    expect(breaker.state).toBe('half_open');
    expect(breaker.canClaim()).toBe(true);
  });

  it('reopens for another cool-down when the probe fails', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1_000);
    breaker.canClaim();
    breaker.recordFailure();
    expect(breaker.state).toBe('open');
    advance(500);
    expect(breaker.canClaim()).toBe(false);
    advance(500);
    expect(breaker.canClaim()).toBe(true);
  });
});
