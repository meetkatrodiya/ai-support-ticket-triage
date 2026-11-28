import type { Config } from '../config.ts';
import { FakeEmbedder } from './fake.ts';
import type { Embedder } from './types.ts';
import { VoyageEmbedder } from './voyage.ts';

/** Picks the embedder from EMBEDDINGS_PROVIDER. Config validation guarantees the Voyage key. */
export function createEmbedder(config: Config): Embedder {
  switch (config.EMBEDDINGS_PROVIDER) {
    case 'fake':
      return new FakeEmbedder();
    case 'voyage':
      return new VoyageEmbedder({
        apiKey: config.VOYAGE_API_KEY ?? '',
        model: config.VOYAGE_MODEL,
      });
  }
}
