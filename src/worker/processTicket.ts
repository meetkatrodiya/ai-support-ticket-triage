import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import { triageResults } from '../db/schema.ts';
import { LIMITS, type LlmPurpose, type TriageSource } from '../domain/enums.ts';
import { truncate } from '../domain/text.ts';
import type { Embedder } from '../embeddings/types.ts';
import { PROMPT_VERSION } from '../llm/prompt.ts';
import { parseReplyOutput, parseTriageOutput } from '../llm/schema.ts';
import type { LlmCallResult, LlmProvider, TriageOutput } from '../llm/types.ts';
import { findMostSimilarOpenTicket } from '../repo/duplicates.ts';
import { recordLlmCall } from '../repo/llmCalls.ts';
import {
  cacheTriage,
  fillCachedReply,
  findCachedTriage,
  type CacheKey,
  type CachedTriage,
} from '../repo/triageCache.ts';
import { transitionTicket } from '../repo/tickets.ts';
import { computeBackoffMs } from './backoff.ts';
import type { Claim, WorkerId } from './claim.ts';

export interface WorkerSettings {
  readonly maxAttempts: number;
  readonly maxValidationRetries: number;
  readonly llmTimeoutMs: number;
  readonly backoffBaseMs: number;
  readonly backoffCapMs: number;
}

export interface ProcessDeps {
  readonly db: Db;
  readonly provider: LlmProvider;
  readonly settings: WorkerSettings;
  readonly workerId: WorkerId;
  readonly log: Logger;
  readonly random: () => number;
  readonly now: () => number;
  /** Aborts in-flight provider calls when the worker shuts down. */
  readonly signal?: AbortSignal | undefined;
  /** Duplicate detection runs only when an embedder is given. */
  readonly embedder?: Embedder | undefined;
  readonly duplicates?: DuplicateSettings | undefined;
}

export interface DuplicateSettings {
  /** Cosine similarity at or above which two tickets count as duplicates. */
  readonly threshold: number;
  readonly windowDays: number;
}

/** Written with the result. Empty when detection was skipped or the embedding failed. */
interface DuplicateFields {
  readonly embedding?: number[];
  readonly embeddingModel?: string;
  readonly duplicateOfTicketId?: string;
  readonly duplicateSimilarity?: number;
}

export type ProcessOutcome =
  | { readonly kind: 'triaged'; readonly source: TriageSource }
  | { readonly kind: 'needs_review' }
  | { readonly kind: 'retry_scheduled'; readonly delayMs: number }
  | { readonly kind: 'failed'; readonly reason: 'max_attempts' | 'permanent_error' }
  /** Not enough lease left for another call; handed back to the queue. */
  | { readonly kind: 'released' }
  /** Another worker took over (our lease expired); our result was discarded. */
  | { readonly kind: 'fenced_out' };

/** What the circuit breaker should learn from this claim. */
export type ProviderSignal = 'success' | 'failure' | 'no_call';

export interface ProcessResult {
  readonly outcome: ProcessOutcome;
  readonly provider: ProviderSignal;
}

/** Lease time kept free after the last call, for the commit. */
const COMMIT_MARGIN_MS = 2_000;
const RELEASE_LEASE = { lockToken: null, lockedUntil: null } as const;

interface Run {
  readonly claim: Claim;
  readonly deps: ProcessDeps;
  readonly lockToken: string;
  readonly cacheKey: CacheKey;
  readonly log: Logger;
}

/**
 * Everything that happens to one claimed ticket:
 * cache lookup -> triage (with immediate retries on bad output) -> suggested reply
 * -> duplicate check -> commit. The reply and the duplicate check are best effort.
 * Every write is fenced by the claim's lock token, so a worker whose lease expired can't overwrite
 * the worker that took over. Retries are written to the database (status + next_attempt_at); the
 * worker never sleeps, so a retry survives restarts and can be picked up by any worker.
 */
export async function processTicket(claim: Claim, deps: ProcessDeps): Promise<ProcessResult> {
  const { ticket } = claim;
  if (!ticket.lockToken) throw new Error('A claimed ticket must hold a lock token');
  const run: Run = {
    claim,
    deps,
    lockToken: ticket.lockToken,
    cacheKey: {
      contentHash: ticket.contentHash,
      model: deps.provider.model,
      promptVersion: PROMPT_VERSION,
    },
    log: deps.log.child({ ticketId: ticket.id, attempt: ticket.attempts }),
  };

  // attempts counts claims, including reclaims after a crash and releases for lease budget. Past the
  // budget, stop here: a ticket that keeps crashing its worker must not loop forever.
  if (ticket.attempts > deps.settings.maxAttempts) {
    const outcome = await fail(
      run,
      'max_attempts',
      'Attempt budget used up: the ticket was reclaimed or released too many times',
    );
    return { outcome, provider: 'no_call' };
  }

  const cached = await findCachedTriage(deps.db, run.cacheKey);
  if (cached) {
    run.log.info('triage.cache_hit');
    // The cached result may lack a reply if that call failed the first time: try again (best effort).
    const suggestedReply = cached.suggestedReply ?? (await suggestReply(run, cached.triage));
    const duplicate = await detectDuplicate(run);
    const outcome = await commitTriaged(
      run,
      { triage: cached.triage, suggestedReply },
      'cache',
      duplicate,
    );
    return { outcome, provider: 'no_call' };
  }

  const triage = await triageWithRetries(run);
  switch (triage.kind) {
    case 'valid': {
      const suggestedReply = await suggestReply(run, triage.value);
      const duplicate = await detectDuplicate(run);
      const outcome = await commitTriaged(
        run,
        { triage: triage.value, suggestedReply },
        'llm',
        duplicate,
      );
      return { outcome, provider: 'success' };
    }
    case 'invalid':
      return { outcome: await markNeedsReview(run, triage.issues), provider: 'success' };
    case 'transient':
      return { outcome: await retryOrFail(run, triage.result), provider: 'failure' };
    case 'permanent':
      return { outcome: await fail(run, 'permanent_error', triage.error), provider: 'failure' };
    case 'no_time':
      return { outcome: await release(run), provider: triage.called ? 'success' : 'no_call' };
  }
}

// --- Steps -----------------------------------------------------------------------------------

type TransientResult = Extract<LlmCallResult, { kind: 'transient' }>;

type TriageAttempt =
  | { readonly kind: 'valid'; readonly value: TriageOutput }
  | { readonly kind: 'invalid'; readonly issues: readonly string[] }
  | { readonly kind: 'transient'; readonly result: TransientResult }
  | { readonly kind: 'permanent'; readonly error: string }
  | { readonly kind: 'no_time'; readonly called: boolean };

/**
 * Bad output is retried immediately within this claim (it's the model's answer, not an outage),
 * sending the problems back so the model can correct itself. Provider failures end the claim and
 * are retried later with backoff.
 */
async function triageWithRetries(run: Run): Promise<TriageAttempt> {
  const { deps, claim } = run;
  let issues: readonly string[] = [];

  for (let attempt = 0; attempt <= deps.settings.maxValidationRetries; attempt++) {
    if (!hasLeaseTimeForCall(run)) return { kind: 'no_time', called: attempt > 0 };

    const result = await callSafely(run, (signal) =>
      deps.provider.triage(claim.ticket, { signal, previousIssues: issues }),
    );

    switch (result.kind) {
      case 'ok': {
        const parsed = parseTriageOutput(result.output);
        await record(run, 'triage', result, parsed.ok ? undefined : parsed.issues);
        if (parsed.ok) return { kind: 'valid', value: parsed.value };
        issues = parsed.issues;
        run.log.warn({ issues }, 'triage.validation_failed');
        break;
      }
      case 'invalid_output':
        await record(run, 'triage', result);
        issues = [result.reason];
        run.log.warn({ reason: result.reason }, 'triage.validation_failed');
        break;
      case 'transient':
        await record(run, 'triage', result);
        return { kind: 'transient', result };
      case 'permanent':
        await record(run, 'triage', result);
        return { kind: 'permanent', error: result.error };
    }
  }
  return { kind: 'invalid', issues };
}

/** Best effort: a failed or skipped reply never blocks triage. */
async function suggestReply(run: Run, triage: TriageOutput): Promise<string | null> {
  if (!hasLeaseTimeForCall(run)) {
    run.log.warn('reply.skipped_lease_budget');
    return null;
  }
  const { ticket } = run.claim;
  const result = await callSafely(run, (signal) =>
    run.deps.provider.suggestReply(
      { subject: ticket.subject, body: ticket.body, triage },
      { signal },
    ),
  );
  if (result.kind !== 'ok') {
    await record(run, 'reply', result);
    return null;
  }
  const parsed = parseReplyOutput(result.output);
  await record(run, 'reply', result, parsed.ok ? undefined : parsed.issues);
  return parsed.ok ? parsed.value : null;
}

/** Result, status change, event and cache entry commit together, or not at all. */
async function commitTriaged(
  run: Run,
  value: CachedTriage,
  source: TriageSource,
  duplicate: DuplicateFields,
): Promise<ProcessOutcome> {
  const { deps, claim } = run;
  const committed = await deps.db.transaction(async (tx) => {
    const updated = await transitionTicket(tx, {
      ticketId: claim.ticket.id,
      lockToken: run.lockToken,
      from: ['processing'],
      to: 'triaged',
      set: { ...RELEASE_LEASE, lastError: null, ...duplicate },
      actor: deps.workerId,
      reason: source,
      detail: duplicate.duplicateOfTicketId
        ? { duplicateOf: duplicate.duplicateOfTicketId, similarity: duplicate.duplicateSimilarity }
        : undefined,
    });
    if (!updated) return false;

    await tx.insert(triageResults).values({
      ticketId: claim.ticket.id,
      ...value.triage,
      suggestedReply: value.suggestedReply,
      model: deps.provider.model,
      promptVersion: PROMPT_VERSION,
      source,
    });
    if (source === 'llm') await cacheTriage(tx, run.cacheKey, value);
    else if (value.suggestedReply !== null) {
      await fillCachedReply(tx, run.cacheKey, value.suggestedReply);
    }
    return true;
  });

  if (!committed) return fencedOut(run);
  run.log.info({ source, ...value.triage }, 'ticket.triaged');
  return { kind: 'triaged', source };
}

/**
 * Best effort: embeds the ticket and looks for a very similar open ticket from the same customer.
 * Any failure (or too little lease left) just skips it; triage is never blocked. The embedding is
 * stored even without a match, so later tickets can be compared against this one.
 */
async function detectDuplicate(run: Run): Promise<DuplicateFields> {
  const { embedder, duplicates } = run.deps;
  if (!embedder || !duplicates) return {};
  if (!hasLeaseTimeForCall(run)) {
    run.log.warn('duplicate_check.skipped_lease_budget');
    return {};
  }
  try {
    return await findDuplicate(run, embedder, duplicates);
  } catch (err) {
    // Best effort: an unexpected error here must never cost the triage result we already paid for.
    run.log.warn({ err }, 'duplicate_check.failed');
    return {};
  }
}

async function findDuplicate(
  run: Run,
  embedder: Embedder,
  duplicates: DuplicateSettings,
): Promise<DuplicateFields> {
  const { ticket } = run.claim;
  const result = await embedder.embed(`${ticket.subject}\n\n${ticket.body}`, callSignal(run));
  await recordLlmCall(run.deps.db, {
    ticketId: ticket.id,
    purpose: 'embedding',
    model: embedder.model,
    usage: result.kind === 'ok' ? { inputTokens: result.tokens, outputTokens: null } : null,
    latencyMs: result.latencyMs,
    outcome: result.kind === 'ok' ? 'ok' : result.outcome,
    error: result.kind === 'failed' ? result.error : undefined,
  });
  if (result.kind === 'failed') {
    run.log.warn({ outcome: result.outcome }, 'duplicate_check.embedding_failed');
    return {};
  }
  // A zero vector has no direction: cosine distance to it is NaN, which must never count as a match.
  if (!result.vector.some((x) => x !== 0)) return {};

  const fields = { embedding: result.vector, embeddingModel: embedder.model };
  const nearest = await findMostSimilarOpenTicket(run.deps.db, {
    ticketId: ticket.id,
    customerEmail: ticket.customerEmail,
    vector: result.vector,
    embeddingModel: embedder.model,
    windowDays: duplicates.windowDays,
  });
  const isMatch =
    nearest !== null &&
    Number.isFinite(nearest.similarity) &&
    nearest.similarity >= duplicates.threshold;
  if (!isMatch) return fields;

  run.log.info(
    { duplicateOf: nearest.ticketId, similarity: nearest.similarity },
    'ticket.duplicate_detected',
  );
  return {
    ...fields,
    duplicateOfTicketId: nearest.ticketId,
    duplicateSimilarity: nearest.similarity,
  };
}

async function markNeedsReview(run: Run, issues: readonly string[]): Promise<ProcessOutcome> {
  const tries = run.deps.settings.maxValidationRetries + 1;
  const updated = await transitionTicket(run.deps.db, {
    ticketId: run.claim.ticket.id,
    lockToken: run.lockToken,
    from: ['processing'],
    to: 'needs_review',
    set: {
      ...RELEASE_LEASE,
      lastError: truncate(
        `Model output failed validation ${tries} times: ${issues.join('; ')}`,
        LIMITS.lastErrorMax,
      ),
    },
    actor: run.deps.workerId,
    reason: 'validation_failed',
    detail: { issues },
  });
  if (!updated) return fencedOut(run);
  run.log.warn({ issues }, 'ticket.needs_review');
  return { kind: 'needs_review' };
}

async function retryOrFail(run: Run, result: TransientResult): Promise<ProcessOutcome> {
  const { deps, claim } = run;
  const attempt = claim.ticket.attempts;
  if (attempt >= deps.settings.maxAttempts) {
    return fail(run, 'max_attempts', `${result.outcome}: ${result.error}`);
  }

  const delayMs = computeBackoffMs({
    attempt,
    baseMs: deps.settings.backoffBaseMs,
    capMs: deps.settings.backoffCapMs,
    random: deps.random,
    retryAfterMs: result.retryAfterMs,
  });
  const updated = await transitionTicket(deps.db, {
    ticketId: claim.ticket.id,
    lockToken: run.lockToken,
    from: ['processing'],
    to: 'queued',
    set: {
      ...RELEASE_LEASE,
      nextAttemptAt: sql`now() + make_interval(secs => ${delayMs / 1000})`,
      lastError: truncate(`${result.outcome}: ${result.error}`, LIMITS.lastErrorMax),
    },
    actor: deps.workerId,
    reason: result.outcome,
    detail: { delayMs, attempt },
  });
  if (!updated) return fencedOut(run);
  run.log.warn({ delayMs, outcome: result.outcome }, 'ticket.retry_scheduled');
  return { kind: 'retry_scheduled', delayMs };
}

async function fail(
  run: Run,
  reason: 'max_attempts' | 'permanent_error',
  error: string,
): Promise<ProcessOutcome> {
  const updated = await transitionTicket(run.deps.db, {
    ticketId: run.claim.ticket.id,
    lockToken: run.lockToken,
    from: ['processing'],
    to: 'failed',
    set: { ...RELEASE_LEASE, lastError: truncate(error, LIMITS.lastErrorMax) },
    actor: run.deps.workerId,
    reason,
  });
  if (!updated) return fencedOut(run);
  run.log.error({ reason, error }, 'ticket.failed');
  return { kind: 'failed', reason };
}

/**
 * Hands the ticket back without a result. The attempt is not refunded: the time was spent on slow
 * calls, and refunding could loop forever on a ticket that is always slow.
 */
async function release(run: Run): Promise<ProcessOutcome> {
  const updated = await transitionTicket(run.deps.db, {
    ticketId: run.claim.ticket.id,
    lockToken: run.lockToken,
    from: ['processing'],
    to: 'queued',
    set: { ...RELEASE_LEASE, nextAttemptAt: sql`now()` },
    actor: run.deps.workerId,
    reason: 'lease_budget_exhausted',
  });
  if (!updated) return fencedOut(run);
  run.log.warn('ticket.released');
  return { kind: 'released' };
}

function fencedOut(run: Run): ProcessOutcome {
  run.log.warn('write.fenced_out');
  return { kind: 'fenced_out' };
}

// --- Helpers ---------------------------------------------------------------------------------

/** Only start a call if it can finish (timeout) and still leave time to commit within the lease. */
function hasLeaseTimeForCall(run: Run): boolean {
  const remaining = run.claim.leaseDeadline - run.deps.now();
  return remaining >= run.deps.settings.llmTimeoutMs + COMMIT_MARGIN_MS;
}

/** Enforces our own timeout, and turns an unexpected exception into a transient failure. */
/** Our per-call timeout, combined with the worker's shutdown signal. */
function callSignal(run: Run): AbortSignal {
  const timeout = AbortSignal.timeout(run.deps.settings.llmTimeoutMs);
  return run.deps.signal ? AbortSignal.any([timeout, run.deps.signal]) : timeout;
}

async function callSafely(
  run: Run,
  call: (signal: AbortSignal) => Promise<LlmCallResult>,
): Promise<LlmCallResult> {
  const startedAt = performance.now();
  try {
    return await call(callSignal(run));
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      kind: 'transient',
      outcome: isTimeout ? 'timeout' : 'provider_error',
      error: err instanceof Error ? err.message : String(err),
      latencyMs: performance.now() - startedAt,
    };
  }
}

async function record(
  run: Run,
  purpose: LlmPurpose,
  result: LlmCallResult,
  validationIssues?: readonly string[],
): Promise<void> {
  const base = {
    ticketId: run.claim.ticket.id,
    purpose,
    model: run.deps.provider.model,
    latencyMs: result.latencyMs,
  };
  switch (result.kind) {
    case 'ok':
      await recordLlmCall(run.deps.db, {
        ...base,
        usage: result.usage,
        outcome: validationIssues ? 'invalid_output' : 'ok',
        error: validationIssues?.join('; '),
        rawOutput: validationIssues ? JSON.stringify(result.output) : undefined,
      });
      return;
    case 'invalid_output':
      await recordLlmCall(run.deps.db, {
        ...base,
        usage: result.usage,
        outcome: 'invalid_output',
        error: result.reason,
        rawOutput: result.raw ?? undefined,
      });
      return;
    case 'transient':
      await recordLlmCall(run.deps.db, {
        ...base,
        usage: null,
        outcome: result.outcome,
        error: result.error,
      });
      return;
    case 'permanent':
      await recordLlmCall(run.deps.db, {
        ...base,
        usage: null,
        outcome: 'permanent_error',
        error: result.error,
      });
      return;
  }
}
