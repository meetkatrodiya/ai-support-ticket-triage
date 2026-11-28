import { z } from 'zod';
import { PRIORITIES } from './enums.ts';

/**
 * Keyset pagination cursors. `c` is created_at as a microsecond-precision UTC string straight from
 * Postgres: a JS Date only keeps milliseconds, and rounding would skip or repeat rows on a page edge.
 */
const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

const CursorShape = z.discriminatedUnion('s', [
  z.strictObject({ s: z.literal('created_at'), c: timestamp, i: z.uuid() }),
  z.strictObject({ s: z.literal('priority'), p: z.enum(PRIORITIES), c: timestamp, i: z.uuid() }),
]);

export type Cursor = z.infer<typeof CursorShape>;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** Parses an opaque cursor from the query string; anything tampered with fails validation. */
export const cursorParam = z.string().transform((value, ctx): Cursor => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    decoded = undefined;
  }
  const result = CursorShape.safeParse(decoded);
  if (!result.success) {
    ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
    return z.NEVER;
  }
  return result.data;
});
