import { z } from 'zod';
import { CATEGORIES, LIMITS, PRIORITIES, TICKET_STATUSES } from '../../domain/enums.ts';
import { cursorParam } from '../../domain/cursor.ts';

/** Request schemas for /v1. Objects are strict: unknown fields are a 400, which catches typos. */

export const submitTicket = {
  body: z.strictObject({
    subject: z.string().trim().min(1).max(LIMITS.subjectMax),
    body: z.string().trim().min(1).max(LIMITS.bodyMax),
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
