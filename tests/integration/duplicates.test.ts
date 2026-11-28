import { eq, sql } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.ts';
import { llmCalls, tickets } from '../../src/db/schema.ts';
import { FakeEmbedder } from '../../src/embeddings/fake.ts';
import type { Embedder } from '../../src/embeddings/types.ts';
import { createTicket } from '../../src/repo/tickets.ts';
import { claimNextTicket } from '../../src/worker/claim.ts';
import { processTicket } from '../../src/worker/processTicket.ts';
import { resetDb } from '../helpers/db.ts';
import { ScriptedProvider, okTriage } from '../helpers/scriptedProvider.ts';

const workerId = 'worker:dup-test' as const;

async function submit(
  customerEmail: string,
  body = 'My card was charged twice for order 42.',
  subject = 'Charged twice',
) {
  const r = await createTicket({ subject, body, customerEmail }, {});
  if (r.kind !== 'created') throw new Error('setup failed');
  return r.ticket.id;
}

/** Claims the next ticket and processes it with a model that always answers validly. */
async function processNext(embedder: Embedder = new FakeEmbedder()) {
  const claim = await claimNextTicket(db, { workerId, leaseSeconds: 120 });
  if (!claim) throw new Error('nothing to claim');
  return processTicket(claim, {
    db,
    provider: new ScriptedProvider([okTriage()]),
    embedder,
    duplicates: { threshold: 0.9, windowDays: 7 },
    settings: {
      maxAttempts: 3,
      maxValidationRetries: 2,
      llmTimeoutMs: 1_000,
      backoffBaseMs: 10_000,
      backoffCapMs: 600_000,
    },
    workerId,
    log: pino({ level: 'silent' }),
    random: () => 0,
    now: Date.now,
  });
}

async function row(id: string) {
  const [r] = await db.select().from(tickets).where(eq(tickets.id, id));
  return r!;
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('duplicate detection', () => {
  it('links a new ticket to a very similar open ticket from the same customer', async () => {
    const first = await submit('jane@example.com');
    await processNext();
    const second = await submit('jane@example.com', 'Charged twice for order 42, my card.');
    await processNext();

    expect(await row(first)).toMatchObject({
      duplicateOfTicketId: null,
      embeddingModel: 'fake-embed-v1',
    });
    const dup = await row(second);
    expect(dup.status).toBe('triaged');
    expect(dup.duplicateOfTicketId).toBe(first);
    expect(dup.duplicateSimilarity).toBeGreaterThan(0.9);
  });

  it('also checks tickets whose triage came from the cache', async () => {
    const first = await submit('jane@example.com');
    await processNext();
    const second = await submit('jane@example.com'); // identical text: a cache hit
    const result = await processNext();

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'cache' });
    expect((await row(second)).duplicateOfTicketId).toBe(first);
  });

  it('does not link tickets from different customers', async () => {
    await submit('jane@example.com');
    await processNext();
    const other = await submit('omar@example.com');
    await processNext();
    expect((await row(other)).duplicateOfTicketId).toBeNull();
  });

  it('ignores tickets outside the time window and failed tickets', async () => {
    const old = await submit('jane@example.com');
    await processNext();
    await db
      .update(tickets)
      .set({ createdAt: sql`now() - interval '8 days'` })
      .where(eq(tickets.id, old));
    const failedOne = await submit('jane@example.com', 'charged twice order 42 card');
    await processNext();
    await db.update(tickets).set({ status: 'failed' }).where(eq(tickets.id, failedOne));

    const fresh = await submit('jane@example.com', 'My card got charged twice for order 42');
    await processNext();

    expect((await row(fresh)).duplicateOfTicketId).toBeNull();
  });

  it('still triages the ticket when the embedder throws unexpectedly', async () => {
    const throwing: Embedder = {
      model: 'throwing-embed',
      embed: () => Promise.reject(new Error('socket hang up')),
    };
    const id = await submit('jane@example.com');
    const result = await processNext(throwing);

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
    expect(await row(id)).toMatchObject({ status: 'triaged', duplicateOfTicketId: null });
  });

  it('does not link tickets whose text gives an empty vector (similarity would be NaN)', async () => {
    // Only stop words / non-Latin script: the fake embedder has nothing to hash.
    await submit('jane@example.com', 'मेरा भुगतान दो बार कट गया', 'भुगतान');
    await processNext();
    const second = await submit('jane@example.com', 'लॉगिन नहीं हो रहा है', 'लॉगिन');
    await processNext();

    expect((await row(second)).duplicateOfTicketId).toBeNull();
  });

  it('still triages the ticket when embedding fails, and records the failed call', async () => {
    const failing: Embedder = {
      model: 'broken-embed',
      embed: () =>
        Promise.resolve({ kind: 'failed', outcome: 'provider_error', error: '503', latencyMs: 5 }),
    };
    const id = await submit('jane@example.com');
    const result = await processNext(failing);

    expect(result.outcome).toEqual({ kind: 'triaged', source: 'llm' });
    expect(await row(id)).toMatchObject({ embedding: null, duplicateOfTicketId: null });
    const calls = await db.select().from(llmCalls).where(eq(llmCalls.purpose, 'embedding'));
    expect(calls).toEqual([
      expect.objectContaining({ outcome: 'provider_error', model: 'broken-embed' }),
    ]);
  });
});
