import { asc, eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.ts';
import { ticketEvents, type TicketEvent } from '../db/schema.ts';
import type { TicketStatus } from '../domain/enums.ts';

/** Who changed a ticket. Worker actors carry their `hostname:pid`. */
export type Actor = 'api' | 'support' | `worker:${string}`;

export interface NewTicketEvent {
  readonly ticketId: string;
  readonly fromStatus: TicketStatus | null;
  readonly toStatus: TicketStatus;
  readonly actor: Actor;
  readonly reason: string;
  readonly detail?: Record<string, unknown> | undefined;
  readonly requestId?: string | undefined;
}

/** Must be called inside the same transaction as the status change it describes. */
export async function recordEvent(tx: DbOrTx, event: NewTicketEvent): Promise<void> {
  await tx.insert(ticketEvents).values({
    ticketId: event.ticketId,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    actor: event.actor,
    reason: event.reason,
    detail: event.detail ?? null,
    requestId: event.requestId ?? null,
  });
}

/** A ticket's timeline, oldest first. */
export async function listEvents(executor: DbOrTx, ticketId: string): Promise<TicketEvent[]> {
  return executor
    .select()
    .from(ticketEvents)
    .where(eq(ticketEvents.ticketId, ticketId))
    .orderBy(asc(ticketEvents.id));
}
