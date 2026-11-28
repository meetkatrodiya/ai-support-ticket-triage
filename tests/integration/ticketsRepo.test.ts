import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.ts';
import { ticketEvents, tickets } from '../../src/db/schema.ts';
import { createTicket, requeueTicket, transitionTicket } from '../../src/repo/tickets.ts';
import { resetDb } from '../helpers/db.ts';

const input = {
  subject: 'Charged twice',
  body: 'My card was charged twice for order 42.',
  customerEmail: 'jane@example.com',
};

async function eventsFor(ticketId: string) {
  return db
    .select()
    .from(ticketEvents)
    .where(eq(ticketEvents.ticketId, ticketId))
    .orderBy(ticketEvents.id);
}

/** Puts a ticket into `processing` with a known lock token, as a worker claim would. */
async function markProcessing(ticketId: string, lockToken: string) {
  await db
    .update(tickets)
    .set({ status: 'processing', lockToken, lockedUntil: new Date(Date.now() + 60_000) })
    .where(eq(tickets.id, ticketId));
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('createTicket', () => {
  it('creates a queued ticket with its content hash and a "created" event', async () => {
    const result = await createTicket(input, { requestId: 'req-1' });

    expect(result.kind).toBe('created');
    if (result.kind !== 'created') return;
    expect(result.ticket.status).toBe('queued');
    expect(result.ticket.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const events = await eventsFor(result.ticket.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      fromStatus: null,
      toStatus: 'queued',
      actor: 'api',
      reason: 'created',
      requestId: 'req-1',
    });
  });

  it('returns the original ticket when the same idempotency key is retried with the same content', async () => {
    const first = await createTicket({ ...input, idempotencyKey: 'k-1' }, {});
    const second = await createTicket({ ...input, idempotencyKey: 'k-1' }, {});

    expect(first.kind).toBe('created');
    expect(second.kind).toBe('existing');
    if (first.kind !== 'created' || second.kind !== 'existing') return;
    expect(second.ticket.id).toBe(first.ticket.id);
    expect(await db.$count(tickets)).toBe(1);
    expect(await eventsFor(first.ticket.id)).toHaveLength(1);
  });

  it('reports a conflict when the same idempotency key is reused with different content', async () => {
    await createTicket({ ...input, idempotencyKey: 'k-1' }, {});
    const reused = await createTicket(
      { ...input, body: 'A different problem', idempotencyKey: 'k-1' },
      {},
    );

    expect(reused.kind).toBe('idempotency_conflict');
    expect(await db.$count(tickets)).toBe(1);
  });

  it('scopes idempotency keys per customer', async () => {
    const a = await createTicket({ ...input, idempotencyKey: 'k-1' }, {});
    const b = await createTicket(
      { ...input, customerEmail: 'other@example.com', idempotencyKey: 'k-1' },
      {},
    );

    expect(a.kind).toBe('created');
    expect(b.kind).toBe('created');
  });
});

describe('transitionTicket', () => {
  it('applies the change and records an event when the lock token matches', async () => {
    const created = await createTicket(input, {});
    if (created.kind !== 'created') throw new Error('setup failed');
    const token = randomUUID();
    await markProcessing(created.ticket.id, token);

    const updated = await transitionTicket(db, {
      ticketId: created.ticket.id,
      lockToken: token,
      from: ['processing'],
      to: 'needs_review',
      set: { lockToken: null, lockedUntil: null, lastError: 'invalid output' },
      actor: 'worker:test',
      reason: 'validation_failed',
      detail: { attempts: 3 },
    });

    expect(updated?.status).toBe('needs_review');
    const events = await eventsFor(created.ticket.id);
    expect(events.at(-1)).toMatchObject({
      fromStatus: 'processing',
      toStatus: 'needs_review',
      actor: 'worker:test',
      reason: 'validation_failed',
      detail: { attempts: 3 },
    });
  });

  it('changes nothing and records no event when the lock token is stale (fencing)', async () => {
    const created = await createTicket(input, {});
    if (created.kind !== 'created') throw new Error('setup failed');
    await markProcessing(created.ticket.id, randomUUID());

    const updated = await transitionTicket(db, {
      ticketId: created.ticket.id,
      lockToken: randomUUID(),
      from: ['processing'],
      to: 'triaged',
      set: { lockToken: null, lockedUntil: null },
      actor: 'worker:stale',
      reason: 'llm',
    });

    expect(updated).toBeNull();
    const [row] = await db.select().from(tickets).where(eq(tickets.id, created.ticket.id));
    expect(row?.status).toBe('processing');
    expect(await eventsFor(created.ticket.id)).toHaveLength(1);
  });

  it('refuses a transition from a status that is not allowed', async () => {
    const created = await createTicket(input, {});
    if (created.kind !== 'created') throw new Error('setup failed');

    const updated = await transitionTicket(db, {
      ticketId: created.ticket.id,
      from: ['needs_review', 'failed'],
      to: 'queued',
      set: {},
      actor: 'support',
      reason: 'requeued',
    });

    expect(updated).toBeNull();
  });
});

describe('requeueTicket', () => {
  it('sends a needs_review ticket back to the queue with a fresh attempt budget', async () => {
    const created = await createTicket(input, {});
    if (created.kind !== 'created') throw new Error('setup failed');
    await db
      .update(tickets)
      .set({ status: 'needs_review', attempts: 4, lastError: 'invalid output' })
      .where(eq(tickets.id, created.ticket.id));

    const result = await requeueTicket(created.ticket.id, { requestId: 'req-9' });

    expect(result.kind).toBe('requeued');
    const [row] = await db.select().from(tickets).where(eq(tickets.id, created.ticket.id));
    expect(row).toMatchObject({ status: 'queued', attempts: 0, lastError: null });
    expect((await eventsFor(created.ticket.id)).at(-1)).toMatchObject({
      fromStatus: 'needs_review',
      toStatus: 'queued',
      actor: 'support',
      reason: 'requeued',
      requestId: 'req-9',
    });
  });

  it('reports wrong_state for a ticket that is not needs_review or failed', async () => {
    const created = await createTicket(input, {});
    if (created.kind !== 'created') throw new Error('setup failed');

    expect((await requeueTicket(created.ticket.id, {})).kind).toBe('wrong_state');
  });

  it('reports not_found for an unknown ticket', async () => {
    expect((await requeueTicket(randomUUID(), {})).kind).toBe('not_found');
  });
});
