import { and, asc, eq, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { tickets, type Ticket } from '../db/schema.ts';
import { recordEvent } from '../repo/ticketEvents.ts';
import { transitionTicket } from '../repo/tickets.ts';

export type WorkerId = `worker:${string}`;

export interface ClaimOptions {
  readonly workerId: WorkerId;
  readonly leaseSeconds: number;
}

export interface Claim {
  readonly ticket: Ticket;
  /**
   * Local time (ms) by which this worker must be done. Measured from a local timestamp taken before
   * the claim, so it is always slightly earlier than the real expiry in the database: clock
   * differences between app and database can't make the worker overrun its lease.
   */
  readonly leaseDeadline: number;
  /** True when the previous holder's lease had expired (that worker crashed or stalled). */
  readonly reclaimed: boolean;
}

/**
 * Claims the ticket that has been due the longest: a queued ticket whose retry time has come, or a
 * processing ticket whose lease expired. FOR UPDATE SKIP LOCKED means concurrent workers lock
 * different rows and never wait for or collide with each other. The claim takes a fresh lock token
 * (the fencing token checked on every later write), counts the attempt and records the event, all in
 * one transaction.
 */
export async function claimNextTicket(db: Db, options: ClaimOptions): Promise<Claim | null> {
  const startedAt = Date.now();

  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({ id: tickets.id, status: tickets.status })
      .from(tickets)
      .where(
        or(
          and(eq(tickets.status, 'queued'), lte(tickets.nextAttemptAt, sql`now()`)),
          and(eq(tickets.status, 'processing'), lt(tickets.lockedUntil, sql`now()`)),
        ),
      )
      .orderBy(asc(tickets.nextAttemptAt))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!due) return null;

    const [ticket] = await tx
      .update(tickets)
      .set({
        status: 'processing',
        lockToken: sql`gen_random_uuid()`,
        lockedUntil: sql`now() + make_interval(secs => ${options.leaseSeconds})`,
        attempts: sql`${tickets.attempts} + 1`,
        lastClaimedBy: options.workerId,
      })
      .where(eq(tickets.id, due.id))
      .returning();
    if (!ticket) return null;

    const reclaimed = due.status === 'processing';
    await recordEvent(tx, {
      ticketId: ticket.id,
      fromStatus: due.status,
      toStatus: 'processing',
      actor: options.workerId,
      reason: reclaimed ? 'lease_expired' : 'claimed',
      detail: { attempt: ticket.attempts },
    });

    return { ticket, leaseDeadline: startedAt + options.leaseSeconds * 1000, reclaimed };
  });
}

/**
 * Hands a claimed ticket back to the queue during shutdown. The attempt is refunded: stopping the
 * worker is not the ticket's fault. Fenced like every other write, so it does nothing if another
 * worker already took over.
 */
export async function releaseClaimForShutdown(
  db: Db,
  claim: Claim,
  workerId: WorkerId,
): Promise<boolean> {
  if (!claim.ticket.lockToken) return false;
  const released = await transitionTicket(db, {
    ticketId: claim.ticket.id,
    lockToken: claim.ticket.lockToken,
    from: ['processing'],
    to: 'queued',
    set: {
      lockToken: null,
      lockedUntil: null,
      nextAttemptAt: sql`now()`,
      attempts: sql`greatest(${tickets.attempts} - 1, 0)`,
    },
    actor: workerId,
    reason: 'shutdown',
  });
  return released !== null;
}
