import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../../src/db/client.ts';
import { ticketEvents, tickets } from '../../src/db/schema.ts';
import { createTicket } from '../../src/repo/tickets.ts';
import { claimNextTicket } from '../../src/worker/claim.ts';
import { resetDb } from '../helpers/db.ts';

const opts = { workerId: 'worker:test-host:1', leaseSeconds: 120 } as const;

async function newTicket(subject = 'Help'): Promise<string> {
  const result = await createTicket(
    { subject, body: 'Something is wrong', customerEmail: 'a@example.com' },
    {},
  );
  if (result.kind !== 'created') throw new Error('setup failed');
  return result.ticket.id;
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('claimNextTicket', () => {
  it('returns null when nothing is due', async () => {
    expect(await claimNextTicket(db, opts)).toBeNull();
  });

  it('claims a due ticket: takes a lease, counts the attempt and records who claimed it', async () => {
    const id = await newTicket();
    const before = Date.now();

    const claim = await claimNextTicket(db, opts);

    expect(claim?.ticket).toMatchObject({
      id,
      status: 'processing',
      attempts: 1,
      lastClaimedBy: opts.workerId,
    });
    expect(claim?.ticket.lockToken).toEqual(expect.any(String));
    expect(claim?.reclaimed).toBe(false);
    // The deadline comes from the database's own clock, converted to local time.
    expect(claim!.leaseDeadline).toBeGreaterThanOrEqual(before + 119_000);
    expect(claim!.leaseDeadline).toBeLessThanOrEqual(Date.now() + 121_000);

    const events = await db.select().from(ticketEvents).where(eq(ticketEvents.ticketId, id));
    expect(events.at(-1)).toMatchObject({
      fromStatus: 'queued',
      toStatus: 'processing',
      actor: opts.workerId,
      reason: 'claimed',
      detail: { attempt: 1 },
    });
  });

  it('does not claim a ticket whose retry is scheduled in the future', async () => {
    const id = await newTicket();
    await db
      .update(tickets)
      .set({ nextAttemptAt: sql`now() + interval '1 minute'` })
      .where(eq(tickets.id, id));
    expect(await claimNextTicket(db, opts)).toBeNull();
  });

  it('does not claim a ticket another worker holds a valid lease on', async () => {
    const id = await newTicket();
    await db
      .update(tickets)
      .set({
        status: 'processing',
        lockToken: randomUUID(),
        lockedUntil: sql`now() + interval '1 minute'`,
      })
      .where(eq(tickets.id, id));
    expect(await claimNextTicket(db, opts)).toBeNull();
  });

  it('reclaims a ticket whose lease expired (the worker crashed) with a fresh lock token', async () => {
    const id = await newTicket();
    const staleToken = randomUUID();
    await db
      .update(tickets)
      .set({
        status: 'processing',
        attempts: 1,
        lockToken: staleToken,
        lockedUntil: sql`now() - interval '1 second'`,
      })
      .where(eq(tickets.id, id));

    const claim = await claimNextTicket(db, opts);

    expect(claim?.reclaimed).toBe(true);
    expect(claim?.ticket.attempts).toBe(2);
    expect(claim?.ticket.lockToken).not.toBe(staleToken);
    const events = await db.select().from(ticketEvents).where(eq(ticketEvents.ticketId, id));
    expect(events.at(-1)).toMatchObject({
      fromStatus: 'processing',
      toStatus: 'processing',
      reason: 'lease_expired',
    });
  });

  it('claims the ticket that has been due the longest first', async () => {
    const later = await newTicket('later');
    const earlier = await newTicket('earlier');
    await db
      .update(tickets)
      .set({ nextAttemptAt: sql`now() - interval '1 hour'` })
      .where(eq(tickets.id, earlier));

    expect((await claimNextTicket(db, opts))?.ticket.id).toBe(earlier);
    expect((await claimNextTicket(db, opts))?.ticket.id).toBe(later);
  });

  it('never hands the same ticket to two concurrent claimers', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 30; i++) ids.add(await newTicket(`t${i}`));

    const claimed: string[] = [];
    const claimer = async (n: number) => {
      for (;;) {
        const claim = await claimNextTicket(db, { ...opts, workerId: `worker:race:${n}` });
        if (!claim) return;
        claimed.push(claim.ticket.id);
      }
    };
    await Promise.all([1, 2, 3, 4, 5, 6].map(claimer));

    expect(claimed).toHaveLength(30);
    expect(new Set(claimed)).toEqual(ids);
  });
});
