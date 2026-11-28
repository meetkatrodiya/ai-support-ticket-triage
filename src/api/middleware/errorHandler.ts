import type { ErrorRequestHandler, Request } from 'express';
import { ZodError } from 'zod';
import {
  AppError,
  ConflictError,
  InternalError,
  InvalidJsonError,
  PayloadTooLargeError,
  ServiceUnavailableError,
  UnsupportedMediaTypeError,
  ValidationError,
} from '../errors.ts';
import { zodIssuesToDetails } from './validate.ts';

/**
 * Postgres conditions that mean "the database is unreachable right now" rather than "the query is
 * wrong". Only these become 503; any other database error stays a 500 so real bugs are visible.
 */
const DB_UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  '57P01', // admin_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08006', // connection_failure
]);
const UNIQUE_VIOLATION = '23505';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Drizzle wraps driver errors (`cause`), so look a few levels down for a pg/network error code. */
function findErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && isRecord(current); depth++) {
    if (typeof current.code === 'string') return current.code;
    current = current.cause;
  }
  return undefined;
}

function isPoolConnectTimeout(err: unknown): boolean {
  return err instanceof Error && err.message.includes('timeout exceeded when trying to connect');
}

/** Maps any thrown value to an AppError. Unknown errors become a generic 500. */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) return new ValidationError(zodIssuesToDetails('body', err.issues));

  // Errors raised by express.json() carry a `type` field.
  if (isRecord(err) && err.type === 'entity.parse.failed') return new InvalidJsonError();
  if (isRecord(err) && err.type === 'entity.too.large') return new PayloadTooLargeError();
  if (
    isRecord(err) &&
    (err.type === 'charset.unsupported' || err.type === 'encoding.unsupported')
  ) {
    return new UnsupportedMediaTypeError();
  }
  // Any other body-parser error (aborted request, bad length...) is the client's, not a 500.
  if (isRecord(err) && typeof err.type === 'string' && typeof err.status === 'number') {
    if (err.status >= 400 && err.status < 500) {
      return new AppError(err.status, 'BAD_REQUEST', 'The request body could not be read');
    }
  }

  const code = findErrorCode(err);
  if ((code !== undefined && DB_UNAVAILABLE_CODES.has(code)) || isPoolConnectTimeout(err)) {
    return new ServiceUnavailableError();
  }
  if (code === UNIQUE_VIOLATION) return new ConflictError('Resource already exists');

  return new InternalError();
}

/** Registered last. Every error response in the API goes through here. */
export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const appError = toAppError(err);
  const requestId = typeof req.id === 'string' ? req.id : undefined;
  const log = (req as Partial<Pick<Request, 'log'>>).log;

  if (appError.status >= 500) {
    // Full error (stack, SQL) goes to the logs only, never to the client.
    log?.error({ err, code: appError.code }, 'request.failed');
  } else {
    log?.warn({ code: appError.code, details: appError.details }, appError.message);
  }

  if (appError.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(appError.retryAfterSeconds));
  }
  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details ? { details: appError.details } : {}),
      requestId,
    },
  });
};
