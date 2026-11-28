import { eq, inArray } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.ts';
import { ticketEvents, tickets, triageResults } from '../../src/db/schema.ts';
import { FakeProvider, type FakeMode } from '../../src/llm/providers/fake.ts';
import { createTicket } from '../../src/repo/tickets.ts';
import { CircuitBreaker } from '../../src/worker/circuitBreaker.ts';
import { claimNextTicket } from '../../src/worker/claim.ts';
import { WorkerRunner, type RunnerOptions } from '../../src/worker/runner.ts';
import { resetDb } from '../helpers/db.ts';

const silent = pino({ level: 'silent' });

function runner(
  name: string,
  overrides: Partial<RunnerOptions> & { mode?: FakeMode; latencyMs?: number } = {},
): WorkerRunner {
  const { mode = 'none', latencyMs = 30, ...rest } = overrides;
  return new WorkerRunner({
    db,
    provider: new FakeProvider({ mode, latencyMs }),
    workerId: `worker:${name}`,
    log: silent,
    breaker: new CircuitBreaker({ failureThreshold: 3, cooldownMs: 60_000 }),
    settings: {
      concurrency: 2,
      pollIntervalMs: 20,
      leaseSeconds: 60,
      shutdownTimeoutMs: 2_000,
      dbErrorBackoffBaseMs: 10,
      maxAttempts: 5,
      maxValidationRetries: 2,
      llmTimeoutMs: 5_000,
      backoffBaseMs: 60_000,
      backoffCapMs: 600_000,
    },
    random: Math.random,
    now: Date.now,
    ...rest,
  });
}

async function seedTickets(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await createTicket(
      { subject: `Ticket ${i}`, body: `Problem number ${i}`, customerEmail: 'a@example.com' },
      {},
    );
    if (r.kind === 'created') ids.push(r.ticket.id);
  }
  return ids;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor: condition not met in time');
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('WorkerRunner', () => {
  it('two workers process every ticket exactly once', async () => {
    const ids = await seedTickets(12);
    const a = runner('a');
    const b = runner('b');
    a.start();
    b.start();

    await waitFor(async () => (await db.$count(tickets, eq(tickets.status, 'triaged'))) === 12);
    await Promise.all([a.stop(), b.stop()]);

    const results = await db
      .select()
      .from(triageResults)
      .where(inArray(triageResults.ticketId, ids));
    expect(results).toHaveLength(12);
    const claims = await db.select().from(ticketEvents).where(eq(ticketEvents.reason, 'claimed'));
    expect(claims).toHaveLength(12);
    const workers = new Set((await db.select().from(tickets)).map((t) => t.lastClaimedBy));
    expect(workers).toEqual(new Set(['worker:a', 'worker:b']));
  });

  it("stops claiming during a provider outage instead of burning every ticket's attempts", async () => {
    await seedTickets(10);
    const w = runner('outage', { mode: 'outage', latencyMs: 5 });
    w.start();

    await waitFor(() => Promise.resolve(w.breakerState === 'open'));
    await new Promise((r) => setTimeout(r, 200)); // give it time to (wrongly) keep claiming
    await w.stop();

    const rows = await db.select().from(tickets);
    const touched = rows.filter((t) => t.attempts > 0);
    // Threshold 3 plus at most one in-flight claim per slot; the rest keep their full budget.
    expect(touched.length).toBeLessThanOrEqual(3 + 2);
    expect(rows.filter((t) => t.attempts === 0).length).toBeGreaterThanOrEqual(5);
    expect(rows.every((t) => t.status === 'queued')).toBe(true);
  });

  it('keeps running when the database is briefly unavailable', async () => {
    let calls = 0;
    const flakyClaim: typeof claimNextTicket = (...args) => {
      calls++;
      if (calls <= 3) return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
      return claimNextTicket(...args);
    };
    const [id] = await seedTickets(1);
    const w = runner('db-flaky', { claim: flakyClaim });
    w.start();

    await waitFor(async () => {
      const [row] = await db.select().from(tickets).where(eq(tickets.id, id!));
      return row?.status === 'triaged';
    });
    await w.stop();
    expect(calls).toBeGreaterThan(3);
  });

  it('on shutdown, hands unfinished tickets back without charging an attempt', async () => {
    const [id] = await seedTickets(1);
    const w = runner('slow', {
      latencyMs: 3_000,
      settings: {
        concurrency: 1,
        pollIntervalMs: 20,
        leaseSeconds: 60,
        shutdownTimeoutMs: 100,
        dbErrorBackoffBaseMs: 10,
        maxAttempts: 5,
        maxValidationRetries: 2,
        llmTimeoutMs: 10_000,
        backoffBaseMs: 60_000,
        backoffCapMs: 600_000,
      },
    });
    w.start();
    await waitFor(async () => {
      const [row] = await db.select().from(tickets).where(eq(tickets.id, id!));
      return row?.status === 'processing';
    });

    await w.stop();

    const [row] = await db.select().from(tickets).where(eq(tickets.id, id!));
    expect(row).toMatchObject({ status: 'queued', attempts: 0, lockToken: null });
    const events = await db.select().from(ticketEvents).where(eq(ticketEvents.ticketId, id!));
    expect(events.at(-1)).toMatchObject({ toStatus: 'queued', reason: 'shutdown' });
  });
});
