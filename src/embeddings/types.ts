export type EmbedFailureOutcome = 'timeout' | 'rate_limited' | 'provider_error' | 'permanent_error';

export type EmbedResult =
  | {
      readonly kind: 'ok';
      readonly vector: number[];
      readonly tokens: number | null;
      readonly latencyMs: number;
    }
  | {
      readonly kind: 'failed';
      readonly outcome: EmbedFailureOutcome;
      readonly error: string;
      readonly latencyMs: number;
    };

/**
 * Turns ticket text into a vector for duplicate detection. Like LLM providers, embedders return
 * failures instead of throwing. `model` is stored next to every vector: vectors from different
 * models are not comparable, so only same-model vectors are ever compared.
 */
export interface Embedder {
  readonly model: string;
  embed(text: string, signal?: AbortSignal): Promise<EmbedResult>;
}
