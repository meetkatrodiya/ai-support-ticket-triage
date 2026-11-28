import { defineConfig } from 'vitest/config';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://triage:triage@localhost:5432/triage_test';

export default defineConfig({
  test: {
    globalSetup: ['tests/setup/globalSetup.ts'],
    // Integration tests share one database and reset it between tests, so files run one at a time.
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: TEST_DATABASE_URL,
      TEST_DATABASE_URL,
      LOG_LEVEL: 'silent',
      API_KEY: 'test-api-key-123',
      // High enough that API tests aren't throttled; the rate-limit test sets its own limit.
      SUBMIT_RATE_LIMIT_PER_MINUTE: '100000',
      LLM_PROVIDER: 'fake',
      EMBEDDINGS_PROVIDER: 'fake',
    },
  },
});
