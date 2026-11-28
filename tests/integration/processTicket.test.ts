import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.ts';
import {
  llmCalls,
  ticketEvents,
  tickets,
  triageCache,
  triageResults,
} from '../../src/db/schema.ts';
import { contentHash } from '../../src/domain/contentHash.ts';
import { PROMPT_VERSION } from '../../src/llm/prompt.ts';
import { createTicket } from '../../src/repo/tickets.ts';
import { claimNextTicket, type Claim } from '../../src/worker/claim.ts';
import { processTicket, type WorkerSettings } from '../../src/worker/processTicket.ts';
import { resetDb } from '../helpers/db.ts';
import {
  ScriptedProvider,
  badOutput,
  okTriage,
  permanent,
  refusal,
  transient,
  type Step,
} from '../helpers/scriptedProvider.ts';

const settings: WorkerSettings = {
  maxAttempts: 3,
  maxValidationRetries: 2,
  llmTimeoutMs: 1_000,
  backoffBaseMs: 10_000,
  backoffCapMs: 600_000,
};
const workerId = 'worker:test:1' as const;
const ticketInput = {
  subject: 'Charged twice',
  body: 'My card was charged twice for order 42.',
  customerEmail: 'jane@example.com',
};

async function claimFresh(): Promise<Claim> {
  const created = await createTicket(ticketInput, {});
  if (created.kind !== 'created') throw new Error('setup failed');
  const claim = await claimNextTicket(db, { workerId, leaseSeconds: 120 });
  if (!claim) throw new Error('nothing claimed');
  return claim;
}

function run(claim: Claim, provider: ScriptedProvider) {
  return processTicket(claim, {
    db,
    provider,
    settings,
    workerId,
    log: pino({ level: 'silent' }),
    random: () => 0,
    now: Date.now,
  });
}

async function ticketRow(id: string) {
  const [row] = await db.select().from(tickets).where(eq(tickets.id, id));
  return row!;
}
async function resultRows(id: string) {
  return db.select().from(triageResults).where(eq(triageResults.ticketId, id));
}
async function callRows(id: string) {
  return db.select().from(llmCalls).where(eq(llmCalls.ticketId, id)).orderBy(llmCalls.id);
}
async function lastEvent(id: string) {
  const rows = await db
    .select()
    .from(ticketEvents)
    .where(eq(ticketEvents.ticketId, id))
    .orderBy(ticketEvents.id);
  return rows.at(-1);
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('processTicket: success', () => {
  it('stores a valid result with its reply, releases the lease and caches it', async () => {
    const claim = await claimFresh();
    const result = await run(claim, new ScriptedProvider([okTriage()]));

    expect(result).toEqual({ outcome: { kind: 'triaged', source: 'llm' }, provider: 'success' });
    expect(await ticketRow(claim.ticket.id)).toMatchObject({
      status: 'triaged',
      lockToken: null,
      lockedUntil: null,
    });
    expect(await resultRows(claim.ticket.id)).toEqual([
      expect.objectContaining({
        category: 'billing',
        priority: 'high',
        source: 'llm',
        model: 'scripted-v1',
        promptVersion: PROMPT_VERSION,
        suggestedReply: 'Hi, sorry about the double charge.',
      }),
    ]);
    expect(await db.$count(triageCache)).toBe(1);
    expect((await callRows(claim.ticket.id)).map((c) => [c.purpose, c.outcome])).toEqual([
      ['triage', 'ok'],
      ['reply', 'ok'],
    ]);
    expect(await lastEvent(claim.ticket.id)).toMatchObject({
      fromStatus: 'processing',
      toStatus: 'triaged',
      actor: workerId,
      reason: 'llm',
    });
  });

  it('reuses a cached result for identical text without calling the model', async () => {
    await db.insert(triageCache).values({
      contentHash: contentHash(ticketInput.subject, ticketInput.body),
      model: 'scripted-v1',
      promptVersion: PROMPT_VERSION,
      category: 'billing',
      priority: 'urgent',
      summary: 'Cached summary.',
      suggestedReply: 'Cached reply.',
    });
    const claim = await claimFresh();
    const provider = new ScriptedProvider([]);

    const result = await run(claim, provider);

    expect(result).toEqual({ outcome: { kind: 'triaged', source: 'cache' }, provider: 'no_call' });
    expect(provider.triageCalls).toHaveLength(0);
    expect(await callRows(claim.ticket.id)).toHaveLength(0);
    expect(await resultRows(claim.ticket.id)).toEqual([
      expect.objectContaining({
        priority: 'urgent',
        source: 'cache',
        suggestedReply: 'Cached reply.',
      }),
    ]);
  });

  it('generates the missing reply for a cached result that has none, and fills the cache', async () => {
    const key = {
      contentHash: contentHash(ticketInput.subject, ticketInput.body),
      model: 'scripted-v1',
      promptVersion: PROMPT_VERSION,
    };
    await db.insert(triageCache).values({
      ...key,
      category: 'billing',
      priority: 'high',
      summary: 'Cached summary.',
      suggestedReply: null, // the reply call failed when this was first triaged
    });
    const claim = await claimFresh();
    const provider = new ScriptedProvider([]);

    const result = await run(claim, provider);

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'cache' });
    expect(provider.triageCalls).toHaveLength(0);
    expect(provider.replyCalls).toHaveLength(1);
    expect((await resultRows(claim.ticket.id))[0]?.suggestedReply).toBe(
      'Hi, sorry about the double charge.',
    );
    const [cached] = await db.select().from(triageCache);
    expect(cached?.suggestedReply).toBe('Hi, sorry about the double charge.');
  });

  it('ignores a cached result from a different prompt version', async () => {
    await db.insert(triageCache).values({
      contentHash: contentHash(ticketInput.subject, ticketInput.body),
      model: 'scripted-v1',
      promptVersion: 'an-old-prompt',
      category: 'other',
      priority: 'low',
      summary: 'Stale.',
    });
    const claim = await claimFresh();
    const result = await run(claim, new ScriptedProvider([okTriage()]));
    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
  });

  it('still triages when the suggested reply fails', async () => {
    const claim = await claimFresh();
    const result = await run(
      claim,
      new ScriptedProvider([okTriage()], [transient('rate_limited')]),
    );

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
    expect((await resultRows(claim.ticket.id))[0]?.suggestedReply).toBeNull();
  });
});

describe('processTicket: bad output', () => {
  it('retries invalid output immediately, feeding the problems back, then succeeds', async () => {
    const claim = await claimFresh();
    const provider = new ScriptedProvider([badOutput(), refusal(), okTriage()]);

    const result = await run(claim, provider);

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
    expect(provider.triageCalls).toHaveLength(3);
    expect(provider.triageCalls[1]?.options?.previousIssues?.join(' ')).toContain('category');
    expect(provider.triageCalls[2]?.options?.previousIssues?.join(' ')).toContain('refused');
    const triageCalls = (await callRows(claim.ticket.id)).filter((c) => c.purpose === 'triage');
    expect(triageCalls.map((c) => c.outcome)).toEqual(['invalid_output', 'invalid_output', 'ok']);
    expect(triageCalls[0]?.rawOutput).toContain('refund');
    // In-claim validation retries don't use up the attempt budget.
    expect((await ticketRow(claim.ticket.id)).attempts).toBe(1);
  });

  it('marks the ticket needs_review after the retries, and stores no result at all', async () => {
    const claim = await claimFresh();
    const result = await run(claim, new ScriptedProvider([badOutput(), badOutput(), badOutput()]));

    expect(result).toEqual({ outcome: { kind: 'needs_review' }, provider: 'success' });
    expect(await ticketRow(claim.ticket.id)).toMatchObject({
      status: 'needs_review',
      lockToken: null,
    });
    expect((await ticketRow(claim.ticket.id)).lastError).toContain('category');
    expect(await resultRows(claim.ticket.id)).toHaveLength(0);
    expect(await db.$count(triageCache)).toBe(0);
    expect(await lastEvent(claim.ticket.id)).toMatchObject({ reason: 'validation_failed' });
  });
});

describe('processTicket: provider failures', () => {
  it('schedules a retry with backoff, respecting Retry-After, and frees the lease', async () => {
    const claim = await claimFresh();
    const result = await run(claim, new ScriptedProvider([transient('rate_limited', 30_000)]));

    expect(result).toEqual({
      outcome: { kind: 'retry_scheduled', delayMs: 30_000 },
      provider: 'failure',
    });
    const row = await ticketRow(claim.ticket.id);
    expect(row).toMatchObject({ status: 'queued', lockToken: null, lockedUntil: null });
    expect(row.lastError).toContain('rate_limited');
    const [{ waitSeconds }] = (
      await db.execute(
        sql`select extract(epoch from (next_attempt_at - now()))::float as "waitSeconds" from tickets where id = ${claim.ticket.id}`,
      )
    ).rows as [{ waitSeconds: number }];
    expect(waitSeconds).toBeGreaterThan(28);
    expect(waitSeconds).toBeLessThanOrEqual(30);
    expect(await lastEvent(claim.ticket.id)).toMatchObject({
      toStatus: 'queued',
      reason: 'rate_limited',
      detail: { delayMs: 30_000, attempt: 1 },
    });
  });

  it('fails the ticket once the attempt budget is used up', async () => {
    const claim = await claimFresh();
    await db
      .update(tickets)
      .set({ attempts: settings.maxAttempts })
      .where(eq(tickets.id, claim.ticket.id));
    const exhausted: Claim = {
      ...claim,
      ticket: { ...claim.ticket, attempts: settings.maxAttempts },
    };

    const result = await run(exhausted, new ScriptedProvider([transient('timeout')]));

    expect(result.outcome).toEqual({ kind: 'failed', reason: 'max_attempts' });
    expect(await ticketRow(claim.ticket.id)).toMatchObject({ status: 'failed', lockToken: null });
  });

  it('fails a ticket claimed beyond its attempt budget without calling the model again', async () => {
    // e.g. a ticket that crashed its worker every time and was reclaimed after each lease expiry
    const claim = await claimFresh();
    const overBudget: Claim = {
      ...claim,
      ticket: { ...claim.ticket, attempts: settings.maxAttempts + 1 },
    };
    const provider = new ScriptedProvider([]);

    const result = await run(overBudget, provider);

    expect(result.outcome).toEqual({ kind: 'failed', reason: 'max_attempts' });
    expect(provider.triageCalls).toHaveLength(0);
  });

  it('fails immediately on a permanent error', async () => {
    const claim = await claimFresh();
    const result = await run(claim, new ScriptedProvider([permanent()]));
    expect(result.outcome).toEqual({ kind: 'failed', reason: 'permanent_error' });
    expect((await ticketRow(claim.ticket.id)).lastError).toContain('401');
  });

  it('treats an unexpected exception from the provider as a transient failure', async () => {
    const claim = await claimFresh();
    const throwing: Step = () => {
      throw new Error('socket hang up');
    };
    const result = await run(claim, new ScriptedProvider([throwing]));
    expect(result.outcome.kind).toBe('retry_scheduled');
  });
});

describe('processTicket: lease safety', () => {
  it('discards its result if another worker took over the ticket meanwhile (fencing)', async () => {
    const claim = await claimFresh();
    const stealLease: Step = async () => {
      // Simulates: our lease expired during a slow call and another worker reclaimed the ticket.
      await db
        .update(tickets)
        .set({ lockToken: randomUUID() })
        .where(eq(tickets.id, claim.ticket.id));
      return okTriage();
    };

    const result = await run(claim, new ScriptedProvider([stealLease]));

    expect(result.outcome).toEqual({ kind: 'fenced_out' });
    expect(await resultRows(claim.ticket.id)).toHaveLength(0);
    expect(await ticketRow(claim.ticket.id)).toMatchObject({ status: 'processing' });
    expect(await lastEvent(claim.ticket.id)).toMatchObject({ reason: 'claimed' });
    // The spend is still recorded: the call really happened.
    expect(await callRows(claim.ticket.id)).not.toHaveLength(0);
  });

  it('releases the ticket instead of starting a call that could outlive its lease', async () => {
    const claim = await claimFresh();
    const provider = new ScriptedProvider([]);
    const nearlyExpired: Claim = { ...claim, leaseDeadline: Date.now() + 500 };

    const result = await run(nearlyExpired, provider);

    expect(result).toEqual({ outcome: { kind: 'released' }, provider: 'no_call' });
    expect(provider.triageCalls).toHaveLength(0);
    expect(await ticketRow(claim.ticket.id)).toMatchObject({ status: 'queued', lockToken: null });
    expect(await lastEvent(claim.ticket.id)).toMatchObject({ reason: 'lease_budget_exhausted' });
  });

  it('skips the optional reply rather than risk the lease', async () => {
    const claim = await claimFresh();
    let clock = Date.now();
    const provider = new ScriptedProvider([
      () => {
        clock = claim.leaseDeadline - 500; // the triage call took almost the whole lease
        return okTriage();
      },
    ]);

    const result = await processTicket(claim, {
      db,
      provider,
      settings,
      workerId,
      log: pino({ level: 'silent' }),
      random: () => 0,
      now: () => clock,
    });

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
    expect(provider.replyCalls).toHaveLength(0);
  });
});
