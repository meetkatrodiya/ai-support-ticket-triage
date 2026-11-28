import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { db, type DbOrTx } from '../db/client.ts';
import { tickets, type Ticket } from '../db/schema.ts';
import { contentHash } from '../domain/contentHash.ts';
import type { TicketStatus } from '../domain/enums.ts';
import { recordEvent, type Actor } from './ticketEvents.ts';

export interface RequestContext {
  readonly requestId?: string | undefined;
}

export interface NewTicketInput {
  readonly subject: string;
  readonly body: string;
  /** Already trimmed and lowercased by request validation; the DB CHECK enforces lowercase. */
  readonly customerEmail: string;
  readonly idempotencyKey?: string | undefined;
}

export type CreateTicketResult =
  | { readonly kind: 'created'; readonly ticket: Ticket }
  /** Same idempotency key and same content: a client retry, so return the original ticket. */
  | { readonly kind: 'existing'; readonly ticket: Ticket }
  /** Same idempotency key but different content: the key was reused by mistake. */
  | { readonly kind: 'idempotency_conflict' };

/**
 * Inserts a queued ticket and its "created" event in one transaction.
 * The ticket row is also the queue entry, so a 202 is only possible after both are committed.
 */
export async function createTicket(
  input: NewTicketInput,
  ctx: RequestContext,
): Promise<CreateTicketResult> {
  const hash = contentHash(input.subject, input.body);

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(tickets)
      .values({
        subject: input.subject,
        body: input.body,
        customerEmail: input.customerEmail,
        contentHash: hash,
        idempotencyKey: input.idempotencyKey ?? null,
      })
      .onConflictDoNothing({
        target: [tickets.customerEmail, tickets.idempotencyKey],
        where: sql`${tickets.idempotencyKey} is not null`,
      })
      .returning();

    if (created) {
      await recordEvent(tx, {
        ticketId: created.id,
        fromStatus: null,
        toStatus: 'queued',
        actor: 'api',
        reason: 'created',
        requestId: ctx.requestId,
      });
      return { kind: 'created', ticket: created };
    }

    // The insert can only be skipped by a conflict on (customer_email, idempotency_key).
    const key = input.idempotencyKey;
    if (key === undefined) throw new Error('Insert skipped without an idempotency key');
    const [existing] = await tx
      .select()
      .from(tickets)
      .where(and(eq(tickets.customerEmail, input.customerEmail), eq(tickets.idempotencyKey, key)));
    if (!existing) throw new Error('Idempotency conflict but no existing ticket found');

    return existing.contentHash === hash
      ? { kind: 'existing', ticket: existing }
      : { kind: 'idempotency_conflict' };
  });
}

export interface Transition {
  readonly ticketId: string;
  /** When given, the change only applies if the ticket still holds this lease (fencing). */
  readonly lockToken?: string | undefined;
  /** Statuses the ticket must currently be in for the change to apply. */
  readonly from: readonly TicketStatus[];
  readonly to: TicketStatus;
  /** Other columns to change alongside the status. */
  readonly set: Omit<PgUpdateSetSource<typeof tickets>, 'status'>;
  readonly actor: Actor;
  readonly reason: string;
  readonly detail?: Record<string, unknown> | undefined;
  readonly requestId?: string | undefined;
}

/**
 * The only way a ticket's status changes. Locks the row, checks the expected status and lock token,
 * applies the change and records the event, all in one transaction, so the history can never
 * disagree with the current state. Returns null when the ticket is not in an allowed status or the
 * lock token is stale (a worker whose lease expired): nothing is changed in that case.
 */
export async function transitionTicket(executor: DbOrTx, t: Transition): Promise<Ticket | null> {
  return executor.transaction(async (tx) => {
    const conditions = [eq(tickets.id, t.ticketId), inArray(tickets.status, [...t.from])];
    if (t.lockToken !== undefined) conditions.push(eq(tickets.lockToken, t.lockToken));

    const [current] = await tx
      .select({ status: tickets.status })
      .from(tickets)
      .where(and(...conditions))
      .for('update');
    if (!current) return null;

    const [updated] = await tx
      .update(tickets)
      .set({ ...t.set, status: t.to })
      .where(eq(tickets.id, t.ticketId))
      .returning();
    if (!updated) return null;

    await recordEvent(tx, {
      ticketId: t.ticketId,
      fromStatus: current.status,
      toStatus: t.to,
      actor: t.actor,
      reason: t.reason,
      detail: t.detail,
      requestId: t.requestId,
    });
    return updated;
  });
}

export type RequeueResult =
  | { readonly kind: 'requeued'; readonly ticket: Ticket }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'wrong_state'; readonly status: TicketStatus };

/**
 * Support sends a needs_review or failed ticket back to the queue. A human has looked at it,
 * so it gets a fresh attempt budget and is due immediately.
 */
export async function requeueTicket(ticketId: string, ctx: RequestContext): Promise<RequeueResult> {
  const ticket = await transitionTicket(db, {
    ticketId,
    from: ['needs_review', 'failed'],
    to: 'queued',
    set: { attempts: 0, nextAttemptAt: sql`now()`, lastError: null },
    actor: 'support',
    reason: 'requeued',
    requestId: ctx.requestId,
  });
  if (ticket) return { kind: 'requeued', ticket };

  const [existing] = await db
    .select({ status: tickets.status })
    .from(tickets)
    .where(eq(tickets.id, ticketId));
  return existing ? { kind: 'wrong_state', status: existing.status } : { kind: 'not_found' };
}
