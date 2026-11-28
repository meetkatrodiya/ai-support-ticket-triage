import { and, count, desc, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { llmCalls, tickets, triageResults, type Ticket, type TriageResult } from '../db/schema.ts';
import type { Category, Priority, TicketStatus } from '../domain/enums.ts';
import type { Cursor } from '../domain/cursor.ts';

export interface TicketUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface TicketDetail {
  readonly ticket: Ticket;
  readonly triage: TriageResult | null;
  readonly usage: TicketUsage;
}

export async function getTicketDetail(id: string): Promise<TicketDetail | null> {
  const [row] = await db
    .select({ ticket: tickets, triage: triageResults })
    .from(tickets)
    .leftJoin(triageResults, eq(triageResults.ticketId, tickets.id))
    .where(eq(tickets.id, id));
  if (!row) return null;

  const [usage] = await db
    .select({
      calls: count(),
      inputTokens: sql<number>`coalesce(sum(${llmCalls.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)::int`,
    })
    .from(llmCalls)
    .where(eq(llmCalls.ticketId, id));

  return {
    ticket: row.ticket,
    triage: row.triage,
    usage: usage ?? { calls: 0, inputTokens: 0, outputTokens: 0 },
  };
}

export async function ticketExists(id: string): Promise<boolean> {
  return (await db.$count(tickets, eq(tickets.id, id))) > 0;
}

export interface ListTicketsQuery {
  readonly status?: TicketStatus | undefined;
  readonly category?: Category | undefined;
  readonly priority?: Priority | undefined;
  readonly sort: 'created_at' | 'priority';
  readonly limit: number;
  readonly cursor?: Cursor | undefined;
}

export interface TicketListItem {
  readonly id: string;
  readonly subject: string;
  readonly customerEmail: string;
  readonly status: TicketStatus;
  readonly createdAt: Date;
  readonly duplicateOfTicketId: string | null;
  readonly category: Category | null;
  readonly priority: Priority | null;
  readonly summary: string | null;
}

export interface TicketPage {
  readonly items: readonly TicketListItem[];
  readonly nextCursor: Cursor | null;
}

/** created_at with full microsecond precision, for the pagination cursor. */
const createdAtText = sql<string>`to_char(${tickets.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Keyset pagination: "rows after the last one I saw", using a row comparison that matches the sort
 * order. Unlike OFFSET it doesn't skip or repeat rows as new tickets arrive, and stays fast deep
 * into the list. Sorting by priority lists only triaged tickets, since others have no priority.
 */
export async function listTickets(q: ListTicketsQuery): Promise<TicketPage> {
  const conditions: SQL[] = [];
  if (q.status) conditions.push(eq(tickets.status, q.status));
  if (q.category) conditions.push(eq(triageResults.category, q.category));
  if (q.priority) conditions.push(eq(triageResults.priority, q.priority));
  if (q.sort === 'priority') conditions.push(isNotNull(triageResults.ticketId));

  const cursor = q.cursor;
  if (cursor?.s === 'created_at') {
    conditions.push(
      sql`(${tickets.createdAt}, ${tickets.id}) < (${cursor.c}::timestamptz, ${cursor.i}::uuid)`,
    );
  } else if (cursor?.s === 'priority') {
    conditions.push(
      sql`(${triageResults.priority}, ${tickets.createdAt}, ${tickets.id}) < (${cursor.p}::priority, ${cursor.c}::timestamptz, ${cursor.i}::uuid)`,
    );
  }

  const order =
    q.sort === 'priority'
      ? [desc(triageResults.priority), desc(tickets.createdAt), desc(tickets.id)]
      : [desc(tickets.createdAt), desc(tickets.id)];

  const rows = await db
    .select({
      id: tickets.id,
      subject: tickets.subject,
      customerEmail: tickets.customerEmail,
      status: tickets.status,
      createdAt: tickets.createdAt,
      createdAtText,
      duplicateOfTicketId: tickets.duplicateOfTicketId,
      category: triageResults.category,
      priority: triageResults.priority,
      summary: triageResults.summary,
    })
    .from(tickets)
    .leftJoin(triageResults, eq(triageResults.ticketId, tickets.id))
    .where(and(...conditions))
    .orderBy(...order)
    .limit(q.limit + 1); // one extra row tells us whether there is a next page

  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  let nextCursor: Cursor | null = null;
  if (rows.length > q.limit && last) {
    nextCursor =
      q.sort === 'priority' && last.priority
        ? { s: 'priority', p: last.priority, c: last.createdAtText, i: last.id }
        : { s: 'created_at', c: last.createdAtText, i: last.id };
  }

  return { items: page.map(({ createdAtText: _omit, ...item }) => item), nextCursor };
}
