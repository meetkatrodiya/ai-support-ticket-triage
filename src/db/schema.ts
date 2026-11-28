import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import {
  CATEGORIES,
  EMBEDDING_DIMENSIONS,
  LIMITS,
  LLM_OUTCOMES,
  LLM_PURPOSES,
  PRIORITIES,
  TICKET_STATUSES,
  TRIAGE_SOURCES,
} from '../domain/enums.ts';

// --- Enum types: the database itself rejects any value outside these lists. ---
export const ticketStatus = pgEnum('ticket_status', TICKET_STATUSES);
export const category = pgEnum('category', CATEGORIES);
export const priority = pgEnum('priority', PRIORITIES);
export const triageSource = pgEnum('triage_source', TRIAGE_SOURCES);
export const llmPurpose = pgEnum('llm_purpose', LLM_PURPOSES);
export const llmOutcome = pgEnum('llm_outcome', LLM_OUTCOMES);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** The ticket and its place in the queue. */
export const tickets = pgTable(
  'tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    customerEmail: text('customer_email').notNull(),
    /** sha256 of the normalized subject + body; the cache lookup key. */
    contentHash: text('content_hash').notNull(),
    idempotencyKey: text('idempotency_key'),

    // --- Queue state ---
    status: ticketStatus('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lockToken: uuid('lock_token'),
    lastClaimedBy: text('last_claimed_by'),
    lastError: text('last_error'),

    // --- Duplicate detection ---
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    embeddingModel: text('embedding_model'),
    duplicateOfTicketId: uuid('duplicate_of_ticket_id').references((): AnyPgColumn => tickets.id, {
      onDelete: 'set null',
    }),
    duplicateSimilarity: real('duplicate_similarity'),

    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    check(
      'tickets_subject_length',
      sql`char_length(${t.subject}) between 1 and ${sql.raw(String(LIMITS.subjectMax))}`,
    ),
    check(
      'tickets_body_length',
      sql`char_length(${t.body}) between 1 and ${sql.raw(String(LIMITS.bodyMax))}`,
    ),
    check('tickets_email_lowercase', sql`${t.customerEmail} = lower(${t.customerEmail})`),
    check('tickets_attempts_non_negative', sql`${t.attempts} >= 0`),
    // A ticket holds a lease exactly when it is being processed.
    check(
      'tickets_lease_matches_status',
      sql`(${t.status} = 'processing') = (${t.lockToken} is not null and ${t.lockedUntil} is not null)`,
    ),
    // Claiming: due queued tickets, and processing tickets whose lease expired.
    index('tickets_claim_queued_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'queued'`),
    index('tickets_claim_expired_idx')
      .on(t.lockedUntil)
      .where(sql`${t.status} = 'processing'`),
    // In-flight check while claiming: is a ticket with the same text being processed right now?
    index('tickets_inflight_content_idx')
      .on(t.contentHash)
      .where(sql`${t.status} = 'processing'`),
    // Listing with keyset pagination.
    index('tickets_created_idx').on(t.createdAt.desc(), t.id.desc()),
    index('tickets_status_created_idx').on(t.status, t.createdAt.desc(), t.id.desc()),
    // Duplicate lookups: a customer's recent tickets, then exact distance over those few rows.
    index('tickets_customer_created_idx').on(t.customerEmail, t.createdAt),
    uniqueIndex('tickets_idempotency_idx')
      .on(t.customerEmail, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
  ],
);

/** Validated model output only. At most one row per ticket. */
export const triageResults = pgTable(
  'triage_results',
  {
    ticketId: uuid('ticket_id')
      .primaryKey()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    category: category('category').notNull(),
    priority: priority('priority').notNull(),
    summary: text('summary').notNull(),
    suggestedReply: text('suggested_reply'),
    model: text('model').notNull(),
    promptVersion: text('prompt_version').notNull(),
    source: triageSource('source').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'triage_results_summary_length',
      sql`char_length(${t.summary}) between 1 and ${sql.raw(String(LIMITS.summaryMax))}`,
    ),
    check(
      'triage_results_reply_length',
      sql`${t.suggestedReply} is null or char_length(${t.suggestedReply}) between 1 and ${sql.raw(String(LIMITS.replyMax))}`,
    ),
    index('triage_results_category_priority_idx').on(t.category, t.priority),
  ],
);

/** Reusable results keyed by content + model + prompt version. Insert only. */
export const triageCache = pgTable(
  'triage_cache',
  {
    contentHash: text('content_hash').notNull(),
    model: text('model').notNull(),
    promptVersion: text('prompt_version').notNull(),
    category: category('category').notNull(),
    priority: priority('priority').notNull(),
    summary: text('summary').notNull(),
    suggestedReply: text('suggested_reply'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.contentHash, t.model, t.promptVersion] }),
    check(
      'triage_cache_summary_length',
      sql`char_length(${t.summary}) between 1 and ${sql.raw(String(LIMITS.summaryMax))}`,
    ),
    check(
      'triage_cache_reply_length',
      sql`${t.suggestedReply} is null or char_length(${t.suggestedReply}) between 1 and ${sql.raw(String(LIMITS.replyMax))}`,
    ),
  ],
);

/** One row per provider call: usage tracking and debugging. Append only. */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    ticketId: uuid('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
    purpose: llmPurpose('purpose').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    latencyMs: integer('latency_ms').notNull(),
    outcome: llmOutcome('outcome').notNull(),
    error: text('error'),
    /** Only for invalid_output: what the model actually returned. An audit record, never a result. */
    rawOutput: text('raw_output'),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      'llm_calls_raw_output_length',
      sql`${t.rawOutput} is null or char_length(${t.rawOutput}) <= ${sql.raw(String(LIMITS.rawOutputMax))}`,
    ),
    index('llm_calls_created_idx').on(t.createdAt),
    index('llm_calls_ticket_idx').on(t.ticketId),
  ],
);

/** Append-only history of every status change, written in the same transaction as the change. */
export const ticketEvents = pgTable(
  'ticket_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    ticketId: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    fromStatus: ticketStatus('from_status'),
    toStatus: ticketStatus('to_status').notNull(),
    /** 'api' | 'worker:<host:pid>' | 'support' */
    actor: text('actor').notNull(),
    reason: text('reason').notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    requestId: text('request_id'),
    createdAt: createdAt(),
  },
  (t) => [index('ticket_events_ticket_created_idx').on(t.ticketId, t.createdAt)],
);

export type Ticket = typeof tickets.$inferSelect;
export type TriageResult = typeof triageResults.$inferSelect;
export type TicketEvent = typeof ticketEvents.$inferSelect;
