import type {
  CallOptions,
  LlmCallResult,
  LlmProvider,
  ReplyRequest,
  TicketText,
  TransientOutcome,
} from '../../src/llm/types.ts';

/** A step is a canned result, or a function (for side effects such as stealing the lease). */
export type Step = LlmCallResult | (() => Promise<LlmCallResult> | LlmCallResult);

const usage = { inputTokens: 300, outputTokens: 50 };

export const okTriage = (
  output: unknown = {
    category: 'billing',
    priority: 'high',
    summary: 'Customer was charged twice for order 42.',
  },
): LlmCallResult => ({ kind: 'ok', output, usage, latencyMs: 10 });

export const okReply = (reply = 'Hi, sorry about the double charge.'): LlmCallResult => ({
  kind: 'ok',
  output: { reply },
  usage,
  latencyMs: 10,
});

export const badOutput = (): LlmCallResult =>
  okTriage({ category: 'refund', priority: 'high', summary: 'x' });

export const refusal = (): LlmCallResult => ({
  kind: 'invalid_output',
  reason: 'model refused to answer',
  raw: null,
  usage,
  latencyMs: 10,
});

export const transient = (outcome: TransientOutcome, retryAfterMs?: number): LlmCallResult => ({
  kind: 'transient',
  outcome,
  error: `scripted ${outcome}`,
  retryAfterMs,
  latencyMs: 10,
});

export const permanent = (): LlmCallResult => ({
  kind: 'permanent',
  error: 'scripted 401 invalid api key',
  latencyMs: 10,
});

/** Plays back a fixed script of results and records every call it received. */
export class ScriptedProvider implements LlmProvider {
  readonly model = 'scripted-v1';
  readonly triageCalls: { ticket: TicketText; options: CallOptions | undefined }[] = [];
  readonly replyCalls: ReplyRequest[] = [];

  constructor(
    private readonly triageSteps: Step[],
    private readonly replySteps: Step[] = [okReply()],
  ) {}

  async triage(ticket: TicketText, options?: CallOptions): Promise<LlmCallResult> {
    this.triageCalls.push({ ticket, options });
    return play(this.triageSteps, 'triage');
  }

  async suggestReply(request: ReplyRequest): Promise<LlmCallResult> {
    this.replyCalls.push(request);
    return play(this.replySteps, 'reply');
  }
}

async function play(steps: Step[], what: string): Promise<LlmCallResult> {
  const step = steps.shift();
  if (!step) throw new Error(`ScriptedProvider: no ${what} step left`);
  return typeof step === 'function' ? step() : step;
}
