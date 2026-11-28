import type { DbOrTx } from '../db/client.ts';
import { llmCalls } from '../db/schema.ts';
import { LIMITS, type LlmOutcome, type LlmPurpose } from '../domain/enums.ts';
import { truncate } from '../domain/text.ts';
import type { LlmUsage } from '../llm/types.ts';

export interface NewLlmCall {
  readonly ticketId: string;
  readonly purpose: LlmPurpose;
  readonly model: string;
  readonly usage: LlmUsage | null;
  readonly latencyMs: number;
  readonly outcome: LlmOutcome;
  readonly error?: string | undefined;
  /** Only for invalid output: what the model actually returned, for improving the prompt. */
  readonly rawOutput?: string | undefined;
}

/**
 * Records one provider call. Written right after the call and outside the result transaction: it
 * logs real spend, which happened even if the result is later discarded (fenced out, invalid).
 */
export async function recordLlmCall(db: DbOrTx, call: NewLlmCall): Promise<void> {
  await db.insert(llmCalls).values({
    ticketId: call.ticketId,
    purpose: call.purpose,
    model: call.model,
    inputTokens: call.usage?.inputTokens ?? null,
    outputTokens: call.usage?.outputTokens ?? null,
    latencyMs: Math.round(call.latencyMs),
    outcome: call.outcome,
    error: call.error ? truncate(call.error, LIMITS.lastErrorMax) : null,
    rawOutput: call.rawOutput ? truncate(call.rawOutput, LIMITS.rawOutputMax) : null,
  });
}
