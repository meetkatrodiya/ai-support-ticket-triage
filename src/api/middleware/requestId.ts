import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type {} from 'pino-http'; // declares `req.id` and `req.log`

/** Reasonable IDs only; anything else (too long, odd characters) is replaced, never echoed. */
const SAFE_REQUEST_ID = /^[\w.:-]{1,128}$/;

/**
 * First in the chain. Reuses the caller's X-Request-Id or generates one, and returns it on the
 * response. The same ID appears on every log line and in every error body for this request.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get('x-request-id');
  const id = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  next();
};
