import type { Category, Priority } from '../domain/enums.ts';

export interface TicketText {
  readonly subject: string;
  readonly body: string;
}

export interface TriageOutput {
  readonly category: Category;
  readonly priority: Priority;
  readonly summary: string;
}

export interface ReplyRequest extends TicketText {
  readonly triage: TriageOutput;
}

export interface LlmUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export type TransientOutcome = 'timeout' | 'rate_limited' | 'provider_error';

/**
 * What one provider call produced. Providers never throw for expected failures; they return one of
 * these, and the worker decides what to do. `ok` means "the model answered with a tool call", not
 * "the answer is valid": `output` is still unvalidated and must go through llm/schema.ts.
 */
export type LlmCallResult =
  | {
      readonly kind: 'ok';
      readonly output: unknown;
      readonly usage: LlmUsage;
      readonly latencyMs: number;
    }
  /** The model answered, but not in a usable form: refusal, cut off at max_tokens, no tool call. */
  | {
      readonly kind: 'invalid_output';
      readonly reason: string;
      readonly raw: string | null;
      readonly usage: LlmUsage;
      readonly latencyMs: number;
    }
  /** Worth retrying later: timeouts, rate limits, overload, 5xx, network errors. */
  | {
      readonly kind: 'transient';
      readonly outcome: TransientOutcome;
      readonly error: string;
      readonly retryAfterMs?: number | undefined;
      readonly latencyMs: number;
    }
  /** Retrying won't help: bad request, auth or configuration errors. */
  | {
      readonly kind: 'permanent';
      readonly error: string;
      readonly latencyMs: number;
    };

export interface CallOptions {
  /** Aborts the call when the per-call timeout fires. */
  readonly signal?: AbortSignal | undefined;
  /** Validation problems with the previous answer, sent back so the model can correct itself. */
  readonly previousIssues?: readonly string[] | undefined;
}

export interface LlmProvider {
  /** Part of the cache key and recorded on every result and llm_calls row. */
  readonly model: string;
  triage(ticket: TicketText, options?: CallOptions): Promise<LlmCallResult>;
  suggestReply(request: ReplyRequest, options?: CallOptions): Promise<LlmCallResult>;
}
