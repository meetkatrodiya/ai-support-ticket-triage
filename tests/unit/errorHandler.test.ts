import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../src/api/errors.ts';
import { errorHandler } from '../../src/api/middleware/errorHandler.ts';
import { requestId } from '../../src/api/middleware/requestId.ts';

/** A minimal app whose only route throws the given error, followed by the real error handler. */
function appThrowing(err: unknown) {
  const app = express();
  app.use(requestId);
  app.get('/boom', () => {
    throw err;
  });
  app.use(errorHandler);
  return app;
}

/** Shape of a pg driver error, optionally wrapped the way Drizzle wraps query errors. */
function pgError(code: string, wrapped = true): Error {
  const cause = Object.assign(new Error(`pg error ${code}`), { code });
  return wrapped ? Object.assign(new Error('Failed query: select ...'), { cause }) : cause;
}

describe('errorHandler', () => {
  it('uses the status and code of an AppError', async () => {
    const res = await request(appThrowing(new NotFoundError('Ticket not found'))).get('/boom');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Ticket not found' });
  });

  it('includes the request id in every error body', async () => {
    const res = await request(appThrowing(new NotFoundError('x')))
      .get('/boom')
      .set('X-Request-Id', 'trace-123');
    expect(res.headers['x-request-id']).toBe('trace-123');
    expect(res.body.error.requestId).toBe('trace-123');
  });

  it('turns an unknown error into a generic 500 without leaking details', async () => {
    const err = new Error('relation "secret_table" does not exist at /app/src/repo.ts:42');
    const res = await request(appThrowing(err)).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('secret_table');
    expect(text).not.toContain('repo.ts');
  });

  it('maps an unreachable database to 503 with Retry-After', async () => {
    const res = await request(appThrowing(pgError('ECONNREFUSED', false))).get('/boom');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('maps a database admin shutdown wrapped by the ORM to 503', async () => {
    const res = await request(appThrowing(pgError('57P01'))).get('/boom');
    expect(res.status).toBe(503);
  });

  it('maps a unique violation to 409', async () => {
    const res = await request(appThrowing(pgError('23505'))).get('/boom');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('keeps other database errors as 500 so real bugs are not hidden', async () => {
    const res = await request(appThrowing(pgError('42P01'))).get('/boom');
    expect(res.status).toBe(500);
  });
});
