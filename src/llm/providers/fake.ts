import type { Category, Priority } from '../../domain/enums.ts';
import type {
  CallOptions,
  LlmCallResult,
  LlmProvider,
  ReplyRequest,
  TicketText,
} from '../types.ts';

export type FakeMode = 'none' | 'timeout' | 'rate_limit' | 'malformed' | 'outage' | 'flaky';

export interface FakeProviderOptions {
  readonly mode: FakeMode;
  /** For `flaky`: the share of calls that fail. */
  readonly failRate?: number;
  /** Simulated response time, so demos can see tickets sit in `processing`. */
  readonly latencyMs?: number;
  /** Injected so tests are deterministic. */
  readonly random?: () => number;
}

const CATEGORY_KEYWORDS: readonly (readonly [Category, readonly string[]])[] = [
  ['billing', ['refund', 'charged', 'invoice', 'payment', 'billing', 'subscription', 'price']],
  ['technical', ['error', 'crash', 'bug', 'broken', '500', 'down', 'outage', 'slow', 'timeout']],
  ['account', ['password', 'log in', 'login', 'sign in', 'account', '2fa', 'locked out']],
  ['feedback', ['love', 'suggestion', 'feature', 'feedback', 'great', 'wish']],
];

const PRIORITY_KEYWORDS: readonly (readonly [Priority, readonly string[]])[] = [
  // Impact words only: demands like "urgent" or "asap" don't raise priority (same rule as the prompt).
  ['urgent', ['outage', 'down', 'nobody can', 'data loss', 'security breach']],
  ['high', ['charged twice', 'error', 'crash', 'broken', 'cannot', "can't", 'locked out']],
  ['low', ['how do i', 'question', 'suggestion', 'love', 'feature', 'wish']],
];

function firstMatch<T>(
  text: string,
  table: readonly (readonly [T, readonly string[]])[],
): T | undefined {
  return table.find(([, words]) => words.some((w) => text.includes(w)))?.[0];
}

/**
 * A deterministic stand-in for a real model, selected with LLM_PROVIDER=fake. It sits behind the same
 * interface, so the worker, retries and validation run exactly as in production, without a paid key.
 * Failure modes let reviewers watch every retry path.
 */
export class FakeProvider implements LlmProvider {
  readonly model = 'fake-v1';
  private readonly random: () => number;

  constructor(private readonly options: FakeProviderOptions) {
    this.random = options.random ?? Math.random;
  }

  async triage(ticket: TicketText, options?: CallOptions): Promise<LlmCallResult> {
    return this.respond(
      options,
      () => {
        const text = `${ticket.subject} ${ticket.body}`.toLowerCase();
        const category = firstMatch(text, CATEGORY_KEYWORDS) ?? 'other';
        const priority = firstMatch(text, PRIORITY_KEYWORDS) ?? 'medium';
        const topic = ticket.subject
          .replace(/[.!?]+/g, '')
          .trim()
          .slice(0, 150);
        return { category, priority, summary: `The customer wrote about "${topic}".` };
      },
      ticket,
    );
  }

  async suggestReply(request: ReplyRequest, options?: CallOptions): Promise<LlmCallResult> {
    return this.respond(
      options,
      () => ({
        reply: `Hi, thanks for contacting us about "${request.subject}". We're looking into it and will get back to you shortly.`,
      }),
      request,
    );
  }

  private async respond(
    options: CallOptions | undefined,
    answer: () => Record<string, unknown>,
    ticket: TicketText,
  ): Promise<LlmCallResult> {
    if (this.options.latencyMs) await sleep(this.options.latencyMs, options?.signal);
    const latencyMs = this.options.latencyMs ?? 0;
    const usage = {
      inputTokens: 250 + Math.ceil((ticket.subject.length + ticket.body.length) / 4),
      outputTokens: 40,
    };

    const mode = this.effectiveMode();
    switch (mode) {
      case 'none':
        return { kind: 'ok', output: answer(), usage, latencyMs };
      case 'malformed':
        // Well-shaped but wrong: the validator, not the provider, must catch it.
        return {
          kind: 'ok',
          output: { category: 'refund', priority: 'critical', summary: '', reply: '' },
          usage,
          latencyMs,
        };
      case 'timeout':
        return {
          kind: 'transient',
          outcome: 'timeout',
          error: 'fake: request timed out',
          latencyMs,
        };
      case 'rate_limit':
        return {
          kind: 'transient',
          outcome: 'rate_limited',
          error: 'fake: 429 rate limited',
          retryAfterMs: 2_000,
          latencyMs,
        };
      case 'outage':
        return {
          kind: 'transient',
          outcome: 'provider_error',
          error: 'fake: 503 unavailable',
          latencyMs,
        };
    }
  }

  /** `flaky` fails a share of calls with a randomly chosen failure; every other mode is fixed. */
  private effectiveMode(): Exclude<FakeMode, 'flaky'> {
    if (this.options.mode !== 'flaky') return this.options.mode;
    if (this.random() >= (this.options.failRate ?? 0.3)) return 'none';
    const failures = ['timeout', 'rate_limit', 'outage', 'malformed'] as const;
    return failures[Math.floor(this.random() * failures.length)] ?? 'timeout';
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    });
  });
}
