/**
 * Single source of truth for every enumerated value in the system.
 * The Drizzle pgEnums, the API request schemas and the LLM output schema all import from here,
 * so the allowed values can never drift apart.
 */

export const CATEGORIES = ['billing', 'technical', 'account', 'feedback', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Declared from least to most urgent: Postgres enum order makes `ORDER BY priority DESC` put urgent first. */
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const TICKET_STATUSES = [
  'queued',
  'processing',
  'triaged',
  'needs_review',
  'failed',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Where a triage result came from: a paid model call, or reused from the cache. */
export const TRIAGE_SOURCES = ['llm', 'cache'] as const;
export type TriageSource = (typeof TRIAGE_SOURCES)[number];

export const LLM_PURPOSES = ['triage', 'reply', 'embedding'] as const;
export type LlmPurpose = (typeof LLM_PURPOSES)[number];

export const LLM_OUTCOMES = [
  'ok',
  'invalid_output',
  'timeout',
  'rate_limited',
  'provider_error',
  'permanent_error',
] as const;
export type LlmOutcome = (typeof LLM_OUTCOMES)[number];

/** Limits shared by request validation, LLM output validation and DB CHECK constraints. */
export const LIMITS = {
  subjectMax: 200,
  bodyMax: 10_000,
  summaryMax: 300,
  replyMax: 2_000,
  rawOutputMax: 2_000,
  lastErrorMax: 1_000,
} as const;

/** Embedding size: Voyage's 4-series default, and the size of the tickets.embedding column. */
export const EMBEDDING_DIMENSIONS = 1024;
