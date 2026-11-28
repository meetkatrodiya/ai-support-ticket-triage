import type { Config } from '../config.ts';
import { AnthropicProvider } from './providers/anthropic.ts';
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
      return new AnthropicProvider({
        model: config.ANTHROPIC_MODEL,
        apiKey: config.ANTHROPIC_API_KEY,
        timeoutMs: config.LLM_TIMEOUT_MS,
      });
  }
}
