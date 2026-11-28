import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { sleep, sleepUnlessAborted } from '../../src/lib/sleep.ts';

describe('sleepUnlessAborted (worker pauses)', () => {
  it('leaves no listener behind on a long-lived signal, however many times it is used', async () => {
    const controller = new AbortController();
    for (let i = 0; i < 50; i++) await sleepUnlessAborted(1, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('returns early when the signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pause = sleepUnlessAborted(5_000, controller.signal);
    controller.abort();
    await pause;
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('returns at once for a signal that is already aborted', async () => {
    const started = Date.now();
    await sleepUnlessAborted(5_000, AbortSignal.abort());
    expect(Date.now() - started).toBeLessThan(100);
  });
});

describe('sleep (simulated work that can be cancelled)', () => {
  it('rejects with the signal reason, so a timeout is recognisable as a TimeoutError', async () => {
    await expect(sleep(5_000, AbortSignal.timeout(10))).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  it('leaves no listener behind when it completes normally', async () => {
    const controller = new AbortController();
    for (let i = 0; i < 20; i++) await sleep(1, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});
