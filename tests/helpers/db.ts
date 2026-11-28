import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.ts';

/** Empties every table so each test starts from a known state. */
export async function resetDb(): Promise<void> {
  await db.execute(
    sql`truncate table ticket_events, llm_calls, triage_results, triage_cache, tickets restart identity cascade`,
  );
}
