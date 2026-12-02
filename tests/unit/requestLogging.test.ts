import { Writable } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { httpLogger } from '../../src/api/app.ts';
import { errorHandler } from '../../src/api/middleware/errorHandler.ts';
import { requestId } from '../../src/api/middleware/requestId.ts';
import { createLogger } from '../../src/logger.ts';

/**
 * The per-request logger (req.log) is a pino-http child logger, configured separately from the base
 * logger. This drives the production setup end to end: request id -> request logger -> a route that
 * fails with a database error -> the real error handler, which logs through req.log.
 */
function appWithCapturedLogs(err: unknown) {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'api',
    level: 'info',
    destination: new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    }),
  });
  const app = express();
  app.use(requestId);
  app.use(httpLogger(logger));
  app.post('/boom', () => {
    throw err;
  });
  app.use(errorHandler);
  return { app, logs: () => lines.join('') };
}

describe('request logging', () => {
  it('scrubs query parameters from database errors logged during a request', async () => {
    // The shape Drizzle produces when an insert fails: values in the message and in `params`.
    const dbError = Object.assign(
      new Error(
        'Failed query: insert into "tickets" ("subject", "body", "customer_email") values ($1, $2, $3)\nparams: Charged twice,card 4242 4242,jane.doe@example.com',
      ),
      { params: ['Charged twice', 'card 4242 4242', 'jane.doe@example.com'] },
    );
    const { app, logs } = appWithCapturedLogs(dbError);

    const res = await request(app).post('/boom');

    expect(res.status).toBe(500);
    expect(logs()).toContain('request.failed'); // the error handler did log it
    expect(logs()).not.toContain('jane.doe@example.com');
    expect(logs()).not.toContain('4242');
    expect(logs()).not.toContain('Charged twice');
  });
});
