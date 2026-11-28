import { and, cosineDistance, eq, gte, isNotNull, ne, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.ts';
import { tickets } from '../db/schema.ts';

export interface DuplicateQuery {
  readonly ticketId: string;
  readonly customerEmail: string;
  readonly vector: readonly number[];
  readonly embeddingModel: string;
  readonly windowDays: number;
}

export interface SimilarTicket {
  readonly ticketId: string;
  readonly similarity: number;
}

/**
 * The most similar open ticket from the same customer. "Open" means not failed and created within
 * the window (the service has no "resolved" state). Only vectors from the same embedding model are
 * compared.
 *
 * Deliberately no HNSW index: the customer filter (b-tree on customer_email, created_at) narrows
 * this to a handful of rows, and an exact distance over those is cheap and always correct. An
 * approximate index could be chosen by the planner, filter after the search, and miss the match.
 */
export async function findMostSimilarOpenTicket(
  db: DbOrTx,
  q: DuplicateQuery,
): Promise<SimilarTicket | null> {
  const distance = cosineDistance(tickets.embedding, [...q.vector]);
  const [nearest] = await db
    .select({ id: tickets.id, distance })
    .from(tickets)
    .where(
      and(
        eq(tickets.customerEmail, q.customerEmail),
        ne(tickets.id, q.ticketId),
        eq(tickets.embeddingModel, q.embeddingModel),
        isNotNull(tickets.embedding),
        ne(tickets.status, 'failed'),
        gte(tickets.createdAt, sql`now() - make_interval(days => ${q.windowDays})`),
      ),
    )
    .orderBy(distance)
    .limit(1);

  if (!nearest) return null;
  return { ticketId: nearest.id, similarity: 1 - Number(nearest.distance) };
}
