import { z } from 'zod';

// Load .env from the working directory if present (Node >= 20.12). Real environment variables win.
if (process.env.NODE_ENV !== 'test') {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file: rely on the real environment.
  }
}

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url(),

  PORT: z.coerce.number().int().positive().default(3000),
  API_KEY: z.string().min(8).optional(),
  REQUIRE_API_KEY_FOR_SUBMIT: bool,
  SUBMIT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  /**
   * Number of reverse proxies / load balancers in front of the API. Needed so the rate limiter keys on
   * the real client IP (from X-Forwarded-For) instead of the proxy's. 0 = trust none (direct traffic).
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

  LLM_PROVIDER: z.enum(['fake', 'anthropic']).default('fake'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-haiku-5-5'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  FAKE_MODE: z
    .enum(['none', 'timeout', 'rate_limit', 'malformed', 'outage', 'flaky'])
    .default('none'),
  FAKE_FAIL_RATE: z.coerce.number().min(0).max(1).default(0.3),
  FAKE_LATENCY_MS: z.coerce.number().int().min(0).default(300),

  EMBEDDINGS_PROVIDER: z.enum(['fake', 'voyage']).default('fake'),
  VOYAGE_API_KEY: z.string().optional(),
  VOYAGE_MODEL: z.string().default('voyage-4-lite'),
  /**
   * Calibrated on real Voyage embeddings: reworded duplicates scored 0.885-0.974, different problems
   * from the same customer 0.64-0.68. 0.8 sits in that gap; re-tune on real tickets.
   */
  DUPLICATE_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  /** Only tickets created within this many days count as open for duplicate detection. */
  DUPLICATE_WINDOW_DAYS: z.coerce.number().int().positive().default(7),

  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  /** Parallel slots per worker. Each slot claims one ticket only when free (see worker/index.ts). */
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(3),
  LEASE_SECONDS: z.coerce.number().int().positive().default(120),
  MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  MAX_VALIDATION_RETRIES: z.coerce.number().int().min(0).default(2),
  BACKOFF_BASE_MS: z.coerce.number().int().positive().default(10_000),
  BACKOFF_CAP_MS: z.coerce.number().int().positive().default(600_000),
  BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(30_000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof ConfigSchema>;

function loadConfig(): Config {
  const parsed = ConfigSchema.safeParse(process.env);
  if (!parsed.success) {
    // Fail fast at startup with a readable message instead of failing later at runtime.
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.LLM_PROVIDER === 'anthropic' && !cfg.ANTHROPIC_API_KEY) {
    throw new Error(
      'Invalid configuration:\n  ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic',
    );
  }
  if (cfg.LEASE_SECONDS * 1000 < cfg.LLM_TIMEOUT_MS + 2_000) {
    // Otherwise every claim would release its ticket at once without calling the model.
    throw new Error(
      'Invalid configuration:\n  LEASE_SECONDS must cover at least one LLM call (LLM_TIMEOUT_MS) plus 2 seconds',
    );
  }
  if (cfg.EMBEDDINGS_PROVIDER === 'voyage' && !cfg.VOYAGE_API_KEY) {
    throw new Error(
      'Invalid configuration:\n  VOYAGE_API_KEY is required when EMBEDDINGS_PROVIDER=voyage',
    );
  }
  return cfg;
}

export const config: Config = loadConfig();
