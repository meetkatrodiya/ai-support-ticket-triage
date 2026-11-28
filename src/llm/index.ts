import type { Config } from '../config.ts';
import { FakeProvider } from './providers/fake.ts';
import type { LlmProvider } from './types.ts';

/** Picks the provider from LLM_PROVIDER. Both sit behind the same interface. */
export function createLlmProvider(config: Config): LlmProvider {
  switch (config.LLM_PROVIDER) {
    case 'fake':
      return new FakeProvider({
        mode: config.FAKE_MODE,
        failRate: config.FAKE_FAIL_RATE,
        latencyMs: config.FAKE_LATENCY_MS,
      });
    case 'anthropic':
      // Implemented in the next step (Claude Haiku provider).
      throw new Error('LLM_PROVIDER=anthropic is not implemented yet');
  }
}
