import type { Logger } from 'pino';

/**
 * A process that hit an unexpected error is in an unknown state. Log it and exit non-zero so Docker
 * restarts a clean process, rather than limping on half-broken.
 */
export function installCrashHandlers(logger: Logger): void {
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'process.unhandled_rejection');
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'process.uncaught_exception');
    process.exit(1);
  });
}

/** Runs `shutdown` once on SIGTERM or SIGINT, then exits. */
export function onShutdownSignal(logger: Logger, shutdown: () => Promise<void>): void {
  let shuttingDown = false;
  const handle = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'process.shutdown_started');
    shutdown()
      .then(() => {
        logger.info('process.shutdown_complete');
        process.exit(0);
      })
      .catch((err: unknown) => {
        logger.error({ err }, 'process.shutdown_failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', handle);
  process.on('SIGINT', handle);
}
