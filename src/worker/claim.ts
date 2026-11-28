import { and, asc, eq, lt, lte, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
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

/** Another ticket with the same text is being processed right now, under a valid lease. */
function inFlightTwin(id: SQL | string, contentHash: SQL | string): SQL {
  return sql`exists (
    select 1 from ${tickets} as twin
    where twin.content_hash = ${contentHash}
      and twin.status = 'processing'
      and twin.locked_until > now()
      and twin.id <> ${id}
  )`;
}

/**
 * Claims the ticket that has been due the longest: a queued ticket whose retry time has come, or a
 * processing ticket whose lease expired. FOR UPDATE SKIP LOCKED means concurrent workers lock
 * different rows and never wait for or collide with each other. The claim takes a fresh lock token
 * (the fencing token checked on every later write), counts the attempt and records the event, all in
 * one transaction.
 *
 * Identical text is processed one at a time: a ticket whose twin is in flight waits, so when it runs
 * the twin's result is in the cache and nobody pays for the same work twice. Claims that start at the
 * same instant can't see each other's uncommitted work, so the claim also takes a transaction-scoped
 * advisory lock on the content hash (held for milliseconds, never during an LLM call) and re-checks
 * with a fresh statement, which sees any twin claimed meanwhile.
 */
export async function claimNextTicket(db: Db, options: ClaimOptions): Promise<Claim | null> {
  // Losing the race for an identical ticket shouldn't make the slot idle for a poll interval while
  // other tickets are due: look past that text and try again.
  const skipHashes: string[] = [];
  for (let attempt = 0; attempt <= MAX_TWIN_RETRIES; attempt++) {
    const result = await tryClaim(db, options, skipHashes);
    if (result.kind === 'claimed') return result.claim;
    if (result.kind === 'nothing_due') return null;
    skipHashes.push(result.contentHash);
  }
  return null;
}

const MAX_TWIN_RETRIES = 3;

type ClaimAttempt =
  | { readonly kind: 'claimed'; readonly claim: Claim }
  | { readonly kind: 'nothing_due' }
  /** Another worker claimed identical text a moment ago; this ticket must wait for its result. */
  | { readonly kind: 'twin_in_flight'; readonly contentHash: string };

async function tryClaim(
  db: Db,
  options: ClaimOptions,
  skipHashes: readonly string[],
): Promise<ClaimAttempt> {
  const startedAt = Date.now();

  return db.transaction(async (tx): Promise<ClaimAttempt> => {
    const [due] = await tx
      .select({ id: tickets.id, status: tickets.status, contentHash: tickets.contentHash })
      .from(tickets)
      .where(
        and(
          or(
            and(eq(tickets.status, 'queued'), lte(tickets.nextAttemptAt, sql`now()`)),
            and(eq(tickets.status, 'processing'), lt(tickets.lockedUntil, sql`now()`)),
          ),
          not(inFlightTwin(sql`${tickets.id}`, sql`${tickets.contentHash}`)),
          skipHashes.length > 0 ? notInArray(tickets.contentHash, [...skipHashes]) : undefined,
        ),
      )
      .orderBy(asc(tickets.nextAttemptAt))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!due) return { kind: 'nothing_due' };

    // Serialise claims of identical text, then look again with a fresh snapshot.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${due.contentHash}, 0))`);
    const twinCheck = await tx.execute<{ busy: boolean }>(
      sql`select ${inFlightTwin(due.id, due.contentHash)} as busy`,
    );
    if (twinCheck.rows[0]?.busy) return { kind: 'twin_in_flight', contentHash: due.contentHash };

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
    if (!ticket) return { kind: 'nothing_due' };

    const reclaimed = due.status === 'processing';
    await recordEvent(tx, {
      ticketId: ticket.id,
      fromStatus: due.status,
      toStatus: 'processing',
      actor: options.workerId,
      reason: reclaimed ? 'lease_expired' : 'claimed',
      detail: { attempt: ticket.attempts },
    });

    return {
      kind: 'claimed',
      claim: { ticket, leaseDeadline: startedAt + options.leaseSeconds * 1000, reclaimed },
    };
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
