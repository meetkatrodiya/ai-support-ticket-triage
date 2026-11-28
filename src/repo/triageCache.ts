import { and, eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.ts';
import { triageCache } from '../db/schema.ts';
import type { TriageOutput } from '../llm/types.ts';

export interface CacheKey {
  readonly contentHash: string;
  readonly model: string;
  readonly promptVersion: string;
}

export interface CachedTriage {
  readonly triage: TriageOutput;
  readonly suggestedReply: string | null;
}

export async function findCachedTriage(db: DbOrTx, key: CacheKey): Promise<CachedTriage | null> {
  const [row] = await db
    .select()
    .from(triageCache)
    .where(
      and(
        eq(triageCache.contentHash, key.contentHash),
        eq(triageCache.model, key.model),
        eq(triageCache.promptVersion, key.promptVersion),
      ),
    );
  if (!row) return null;
  return {
    triage: { category: row.category, priority: row.priority, summary: row.summary },
    suggestedReply: row.suggestedReply,
  };
}

/**
 * Called inside the same transaction that stores the result, so only results that were actually
 * committed can be cached. Two identical tickets finishing at once both try to insert; the second is
 * a no-op.
 */
export async function cacheTriage(tx: DbOrTx, key: CacheKey, value: CachedTriage): Promise<void> {
  await tx
    .insert(triageCache)
    .values({ ...key, ...value.triage, suggestedReply: value.suggestedReply })
    .onConflictDoNothing();
}
