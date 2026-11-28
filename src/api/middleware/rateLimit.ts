import type { RequestHandler } from 'express';
import { rateLimit, type RateLimitInfo } from 'express-rate-limit';
import { RateLimitError } from '../errors.ts';

const WINDOW_MS = 60_000;

/**
 * Per-client-IP limit on ticket submission, the only public endpoint. Limit hits go through the
 * central error handler, so they get the standard error body plus Retry-After.
 *
 * The counter lives in this process's memory: with several API instances each enforces its own
 * limit. A shared store (Redis, or Postgres) would make it global; noted in the README.
 */
export function submitRateLimiter(limitPerMinute: number): RequestHandler {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: limitPerMinute,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, _res, next) => {
      // express-rate-limit attaches its info to the request; its type augmentation doesn't reach
      // Express 5's Request type, so read it explicitly.
      const info = (req as { rateLimit?: RateLimitInfo }).rateLimit;
      const resetAt = info?.resetTime?.getTime() ?? Date.now() + WINDOW_MS;
      next(new RateLimitError(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))));
    },
  });
}
