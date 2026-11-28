import { Router, type RequestHandler } from 'express';
import { requireApiKey } from '../middleware/auth.ts';
import { ticketRoutes } from './tickets.ts';
import { usageRoutes } from './usage.ts';

export interface V1Options {
  readonly apiKey: string;
  readonly requireApiKeyForSubmit: boolean;
  /** Extra guards on ticket submission, e.g. the rate limiter. */
  readonly submitGuards?: readonly RequestHandler[];
}

/**
 * Version 1 of the API, mounted at /v1. Within v1 only additive changes are allowed; renaming or
 * removing fields, or changing the category/priority lists, needs /v2.
 */
export function v1Router(options: V1Options): Router {
  const auth = requireApiKey(options.apiKey);
  const submitGuards = [
    ...(options.requireApiKeyForSubmit ? [auth] : []),
    ...(options.submitGuards ?? []),
  ];

  const router = Router();
  router.use(ticketRoutes({ auth, submitGuards }));
  router.use(usageRoutes(auth));
  return router;
}
