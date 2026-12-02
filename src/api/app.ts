import express, { type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { config } from '../config.ts';
import { createLogger, serializeError } from '../logger.ts';
import { healthRouter } from './health.ts';
import { errorHandler } from './middleware/errorHandler.ts';
import { notFound } from './middleware/notFound.ts';
import { submitRateLimiter } from './middleware/rateLimit.ts';
import { requestId } from './middleware/requestId.ts';
import { v1Router } from './v1/index.ts';

/**
 * Per-request logging (req.log). pino-http builds its own child logger and, unless told otherwise,
 * its own `err` serializer, which would bypass the base logger's scrubbing and write database error
 * parameters (ticket text, customer emails) to the logs. So the scrubbing serializer is passed here.
 */
export function httpLogger(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    genReqId: (req) => req.id,
    autoLogging: { ignore: (req) => req.url === '/health' },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
    serializers: {
      req: (req: { id: unknown; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: req.url,
      }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      err: serializeError,
    },
  });
}

export interface AppOptions {
  readonly logger?: Logger;
  readonly apiKey?: string | undefined;
  readonly requireApiKeyForSubmit?: boolean;
  readonly submitRateLimitPerMinute?: number;
  readonly trustProxyHops?: number;
  readonly submitGuards?: readonly RequestHandler[];
}

/**
 * Builds the Express app. The order of the chain matters:
 * request id → request logging → health → JSON body (64kb) → /v1 → not found → error handler.
 */
export function createApp(options: AppOptions = {}): Express {
  const logger = options.logger ?? createLogger({ service: 'api', level: config.LOG_LEVEL });
  const apiKey = options.apiKey ?? config.API_KEY;
  if (!apiKey) throw new Error('API_KEY must be set: read endpoints are never left open');

  const app = express();
  app.disable('x-powered-by');
  // Behind N proxies, take the client IP from X-Forwarded-For (rate limiting keys on it). Trusting the
  // header without proxies would let any client pick its own IP, so this is off unless configured.
  const trustProxyHops = options.trustProxyHops ?? config.TRUST_PROXY_HOPS;
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);

  app.use(requestId);
  app.use(httpLogger(logger));

  app.use(healthRouter());
  app.use(express.json({ limit: '64kb' }));
  app.use(
    '/v1',
    v1Router({
      apiKey,
      requireApiKeyForSubmit: options.requireApiKeyForSubmit ?? config.REQUIRE_API_KEY_FOR_SUBMIT,
      submitGuards: [
        submitRateLimiter(options.submitRateLimitPerMinute ?? config.SUBMIT_RATE_LIMIT_PER_MINUTE),
        ...(options.submitGuards ?? []),
      ],
    }),
  );
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
