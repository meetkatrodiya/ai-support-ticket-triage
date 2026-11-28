import { z } from 'zod';
import { EMBEDDING_DIMENSIONS } from '../domain/enums.ts';
import type { EmbedResult, Embedder } from './types.ts';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface VoyageEmbedderOptions {
  readonly apiKey: string;
  /** Default voyage-4-lite: Voyage's latency- and cost-optimised general model. */
  readonly model: string;
  /** Injected in tests; defaults to the global fetch. */
  readonly fetchFn?: FetchLike;
}

const ENDPOINT = 'https://api.voyageai.com/v1/embeddings';

/** The response is untrusted input too: a wrong-sized vector must never reach the vector column. */
const VoyageResponse = z.object({
  data: z
    .array(
      z.object({ embedding: z.array(z.number()).length(EMBEDDING_DIMENSIONS), index: z.number() }),
    )
    .length(1),
  usage: z.object({ total_tokens: z.number() }).optional(),
});

/**
 * Voyage AI embeddings (Anthropic has no embeddings API; Voyage is the provider Anthropic
 * recommends). Both tickets being compared are documents, so both use input_type "document".
 */
export class VoyageEmbedder implements Embedder {
  readonly model: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: VoyageEmbedderOptions) {
    this.model = options.model;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  }

  async embed(text: string, signal?: AbortSignal): Promise<EmbedResult> {
    const startedAt = performance.now();
    const failed = (outcome: Extract<EmbedResult, { kind: 'failed' }>['outcome'], error: string) =>
      ({ kind: 'failed', outcome, error, latencyMs: performance.now() - startedAt }) as const;

    let response: Response;
    try {
      response = await this.fetchFn(ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          input: [text],
          model: this.model,
          input_type: 'document',
          output_dimension: EMBEDDING_DIMENSIONS,
        }),
        signal,
      });
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return failed(isTimeout ? 'timeout' : 'provider_error', String(err));
    }

    if (response.status === 429) return failed('rate_limited', 'voyage: 429 rate limited');
    if (response.status >= 500) return failed('provider_error', `voyage: ${response.status}`);
    if (!response.ok) return failed('permanent_error', `voyage: ${response.status}`);

    let body: unknown;
    try {
      body = await response.json();
    } catch (err) {
      // A non-JSON body, or our timeout firing while the body is still arriving.
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      return failed(
        isTimeout ? 'timeout' : 'provider_error',
        `voyage: unreadable response (${String(err)})`,
      );
    }
    const parsed = VoyageResponse.safeParse(body);
    if (!parsed.success) {
      return failed('permanent_error', 'voyage: unexpected response (wrong vector size?)');
    }
    const [item] = parsed.data.data;
    if (!item) return failed('permanent_error', 'voyage: no embedding returned');
    return {
      kind: 'ok',
      vector: item.embedding,
      tokens: parsed.data.usage?.total_tokens ?? null,
      latencyMs: performance.now() - startedAt,
    };
  }
}
