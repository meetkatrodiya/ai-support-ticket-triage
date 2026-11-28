import { createHash } from 'node:crypto';
import { EMBEDDING_DIMENSIONS } from '../domain/enums.ts';
import type { EmbedResult, Embedder } from './types.ts';

/** Filler words carry no meaning for "is this the same problem?", so they're dropped. */
const STOP_WORDS = new Set(
  (
    'a an and are as at be but by for from has have i in is it its me my of on or our so that ' +
    'the this to was we were with you your'
  ).split(' '),
);

/**
 * A deterministic stand-in for a real embedding model (EMBEDDINGS_PROVIDER=fake): a hashed bag of
 * words. Each word is hashed to one of 1024 positions with a +/- sign, and the vector is normalised
 * to length 1. Identical text gives identical vectors, rewordings that share their words score
 * high, and unrelated text scores near zero. It has no notion of synonyms, which is fine for tests
 * and demos; production uses Voyage.
 */
export class FakeEmbedder implements Embedder {
  readonly model = 'fake-embed-v1';

  embed(text: string): Promise<EmbedResult> {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const words = text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 0 && !STOP_WORDS.has(w));

    for (const word of words) {
      const hash = createHash('sha256').update(word).digest();
      const position = hash.readUInt32BE(0) % EMBEDDING_DIMENSIONS;
      const sign = (hash[4] ?? 0) & 1 ? 1 : -1;
      vector[position] = (vector[position] ?? 0) + sign;
    }

    const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
    const unit = norm === 0 ? vector : vector.map((x) => x / norm);
    return Promise.resolve({ kind: 'ok', vector: unit, tokens: words.length, latencyMs: 0 });
  }
}
