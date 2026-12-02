import { z } from 'zod';
import { CATEGORIES, LIMITS, PRIORITIES, TICKET_STATUSES } from '../../domain/enums.ts';
import { cursorParam } from '../../domain/cursor.ts';
import { addDays, isIsoDay, todayUtc } from '../../domain/dates.ts';
import { hasNoNul } from '../../domain/text.ts';

const NO_NUL = { error: 'must not contain NUL (\\u0000) characters' };

/** Request schemas for /v1. Objects are strict: unknown fields are a 400, which catches typos. */

export const submitTicket = {
  body: z.strictObject({
    subject: z.string().trim().min(1).max(LIMITS.subjectMax).refine(hasNoNul, NO_NUL),
    body: z.string().trim().min(1).max(LIMITS.bodyMax).refine(hasNoNul, NO_NUL),
    customerEmail: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  }),
  // Headers are not strict: clients send many we don't care about.
  headers: z.object({
    'idempotency-key': z.string().trim().min(1).max(255).optional(),
  }),
};

export const ticketById = {
  params: z.strictObject({ id: z.uuid() }),
};

export const listTickets = {
  query: z
    .strictObject({
      status: z.enum(TICKET_STATUSES).optional(),
      category: z.enum(CATEGORIES).optional(),
      priority: z.enum(PRIORITIES).optional(),
      sort: z.enum(['created_at', 'priority']).default('created_at'),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      cursor: cursorParam.optional(),
    })
    .refine((q) => q.cursor === undefined || q.cursor.s === q.sort, {
      error: 'Cursor was issued for a different sort order',
      path: ['cursor'],
    }),
};

const MAX_USAGE_DAYS = 90;
const isoDay = z.string().refine(isIsoDay, { error: 'Expected a date as YYYY-MM-DD' });

/** UTC days, both included. Defaults to the last 7 days ending today. */
export const usageQuery = {
  query: z
    .strictObject({ from: isoDay.optional(), to: isoDay.optional() })
    .transform(({ from, to }) => {
      const end = to ?? todayUtc();
      return { from: from ?? addDays(end, -6), to: end };
    })
    .refine((q) => q.from <= q.to, { error: '`from` must not be after `to`', path: ['from'] })
    .refine((q) => addDays(q.from, MAX_USAGE_DAYS - 1) >= q.to, {
      error: `The range can be at most ${MAX_USAGE_DAYS} days`,
      path: ['to'],
    }),
};
