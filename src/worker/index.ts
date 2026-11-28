import { config } from '../config.ts';
import { db, logPoolErrors, pool } from '../db/client.ts';
import { createEmbedder } from '../embeddings/index.ts';
import { createLlmProvider } from '../llm/index.ts';
import { createLogger, INSTANCE_ID } from '../logger.ts';
import { installCrashHandlers, onShutdownSignal } from '../process.ts';
import { CircuitBreaker } from './circuitBreaker.ts';
import { WorkerRunner } from './runner.ts';

const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL });
installCrashHandlers(logger);
logPoolErrors(logger);

const runner = new WorkerRunner({
  db,
  provider: createLlmProvider(config),
  embedder: createEmbedder(config),
  duplicates: {
    threshold: config.DUPLICATE_SIMILARITY_THRESHOLD,
    windowDays: config.DUPLICATE_WINDOW_DAYS,
  },
  workerId: `worker:${INSTANCE_ID}`,
  log: logger,
  breaker: new CircuitBreaker({
    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
    cooldownMs: config.BREAKER_COOLDOWN_MS,
  }),
  settings: {
    concurrency: config.WORKER_CONCURRENCY,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    leaseSeconds: config.LEASE_SECONDS,
    shutdownTimeoutMs: config.SHUTDOWN_TIMEOUT_MS,
    dbErrorBackoffBaseMs: 1_000,
    maxAttempts: config.MAX_ATTEMPTS,
    maxValidationRetries: config.MAX_VALIDATION_RETRIES,
    llmTimeoutMs: config.LLM_TIMEOUT_MS,
    backoffBaseMs: config.BACKOFF_BASE_MS,
    backoffCapMs: config.BACKOFF_CAP_MS,
  },
  random: Math.random,
  now: Date.now,
});

runner.start();

onShutdownSignal(logger, async () => {
  await runner.stop();
  await pool.end();
});
