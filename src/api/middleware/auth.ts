import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { UnauthorizedError } from '../errors.ts';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Checks the X-API-Key header. Comparing fixed-length digests with timingSafeEqual means the
 * response time doesn't reveal how much of a guessed key was correct.
 */
export function requireApiKey(apiKey: string): RequestHandler {
  const expected = digest(apiKey);
  return (req, _res, next) => {
    const provided = req.get('x-api-key');
    if (provided === undefined || !timingSafeEqual(digest(provided), expected)) {
      next(new UnauthorizedError());
      return;
    }
    next();
  };
}
