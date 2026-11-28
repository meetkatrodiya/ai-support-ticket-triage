import { and, count, gte, lt, sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { llmCalls, triageResults } from '../db/schema.ts';
import { addDays, daysInRange, startOfDay } from '../domain/dates.ts';
import { LLM_PURPOSES, type LlmPurpose } from '../domain/enums.ts';

export interface TokenCounts {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface DailyUsage extends TokenCounts {
  readonly date: string;
  readonly failedCalls: number;
  readonly byPurpose: Readonly<Record<LlmPurpose, TokenCounts>>;
  readonly ticketsTriaged: number;
  /** Results reused from the cache: model calls we did not pay for. */
  readonly cacheHits: number;
}

export interface UsageReport {
  readonly from: string;
  readonly to: string;
  readonly days: readonly DailyUsage[];
  readonly totals: Omit<DailyUsage, 'date' | 'byPurpose'>;
}

const EMPTY: TokenCounts = { calls: 0, inputTokens: 0, outputTokens: 0 };

/**
 * Model calls and tokens per UTC day, from the llm_calls log, plus how many tickets were triaged
 * and how many of those came from the cache. Every day in the range is present, even with no
 * activity, so the series can be charted without gaps.
 */
export async function usageReport(from: string, to: string): Promise<UsageReport> {
  const start = startOfDay(from);
  const end = startOfDay(addDays(to, 1));

  const callDay = sql<string>`to_char(${llmCalls.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const callRows = await db
    .select({
      day: callDay,
      purpose: llmCalls.purpose,
      calls: count(),
      failedCalls: sql<number>`(count(*) filter (where ${llmCalls.outcome} <> 'ok'))::int`,
      inputTokens: sql<number>`coalesce(sum(${llmCalls.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${llmCalls.outputTokens}), 0)::int`,
    })
    .from(llmCalls)
    .where(and(gte(llmCalls.createdAt, start), lt(llmCalls.createdAt, end)))
    .groupBy(callDay, llmCalls.purpose);

  const resultDay = sql<string>`to_char(${triageResults.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const resultRows = await db
    .select({
      day: resultDay,
      triaged: count(),
      cacheHits: sql<number>`(count(*) filter (where ${triageResults.source} = 'cache'))::int`,
    })
    .from(triageResults)
    .where(and(gte(triageResults.createdAt, start), lt(triageResults.createdAt, end)))
    .groupBy(resultDay);

  const days = daysInRange(from, to).map((date): DailyUsage => {
    const forDay = callRows.filter((r) => r.day === date);
    const byPurpose = Object.fromEntries(
      LLM_PURPOSES.map((purpose) => {
        const row = forDay.find((r) => r.purpose === purpose);
        return [purpose, row ? pick(row) : EMPTY];
      }),
    ) as Record<LlmPurpose, TokenCounts>;
    const results = resultRows.find((r) => r.day === date);
    return {
      date,
      ...sum(forDay.map(pick)),
      failedCalls: forDay.reduce((n, r) => n + r.failedCalls, 0),
      byPurpose,
      ticketsTriaged: results?.triaged ?? 0,
      cacheHits: results?.cacheHits ?? 0,
    };
  });

  return {
    from,
    to,
    days,
    totals: {
      ...sum(days),
      failedCalls: days.reduce((n, d) => n + d.failedCalls, 0),
      ticketsTriaged: days.reduce((n, d) => n + d.ticketsTriaged, 0),
      cacheHits: days.reduce((n, d) => n + d.cacheHits, 0),
    },
  };
}

function pick(row: TokenCounts): TokenCounts {
  return { calls: row.calls, inputTokens: row.inputTokens, outputTokens: row.outputTokens };
}

function sum(rows: readonly TokenCounts[]): TokenCounts {
  return rows.reduce(
    (acc, r) => ({
      calls: acc.calls + r.calls,
      inputTokens: acc.inputTokens + r.inputTokens,
      outputTokens: acc.outputTokens + r.outputTokens,
    }),
    EMPTY,
  );
}
