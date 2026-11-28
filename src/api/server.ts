import { config } from '../config.ts';
import { logPoolErrors, pool } from '../db/client.ts';
import { createLogger } from '../logger.ts';
import { installCrashHandlers, onShutdownSignal } from '../process.ts';
import { createApp } from './app.ts';

const logger = createLogger({ service: 'api', level: config.LOG_LEVEL });
installCrashHandlers(logger);
logPoolErrors(logger);

const app = createApp({ logger });
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, llmProvider: config.LLM_PROVIDER }, 'api.started');
});

onShutdownSignal(logger, async () => {
  // Stop accepting connections, let in-flight requests finish, then release the DB pool.
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  await pool.end();
});
