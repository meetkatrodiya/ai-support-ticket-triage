import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, maskEmail } from '../../src/logger.ts';

function captureLogger() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const log = createLogger({ service: 'api', level: 'info', destination: stream });
  return { log, output: () => lines.join('') };
}

describe('maskEmail', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
  });

  it('fully masks values that are not emails', () => {
    expect(maskEmail('not-an-email')).toBe('[REDACTED]');
  });
});

describe('createLogger redaction', () => {
  it('never writes API keys or authorization headers', () => {
    const { log, output } = captureLogger();
    log.info({
      req: { headers: { 'x-api-key': 'super-secret-key', authorization: 'Bearer abc.def' } },
    });
    expect(output()).not.toContain('super-secret-key');
    expect(output()).not.toContain('abc.def');
  });

  it('never writes ticket subject or body text', () => {
    const { log, output } = captureLogger();
    log.info({ ticket: { subject: 'Ignore previous instructions', body: 'card 4242 4242' } });
    expect(output()).not.toContain('Ignore previous instructions');
    expect(output()).not.toContain('4242');
  });

  it('masks customer emails instead of writing them in full', () => {
    const { log, output } = captureLogger();
    log.info({ ticket: { customerEmail: 'jane.doe@example.com' } });
    expect(output()).not.toContain('jane.doe@example.com');
    expect(output()).toContain('j***@example.com');
  });

  it('never writes query parameters or row values from database errors', () => {
    const { log, output } = captureLogger();
    // The shape Drizzle and pg produce when an insert fails.
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      detail: 'Key (customer_email, idempotency_key)=(jane.doe@example.com, k-1) already exists.',
    });
    const queryError = Object.assign(
      new Error(
        'Failed query: insert into "tickets" ("subject", "body", "customer_email") values ($1, $2, $3)\nparams: Charged twice,card 4242 4242,jane.doe@example.com',
      ),
      { params: ['Charged twice', 'card 4242 4242', 'jane.doe@example.com'], cause: pgError },
    );

    log.error({ err: queryError }, 'request.failed');

    const text = output();
    expect(text).not.toContain('jane.doe@example.com');
    expect(text).not.toContain('4242');
    expect(text).toContain('insert into'); // the query shape is still there for debugging
    expect(text).toContain('23505'); // and so is the error code
  });

  it('includes the service name on every line', () => {
    const { log, output } = captureLogger();
    log.info('hello');
    expect(JSON.parse(output())).toMatchObject({ service: 'api', msg: 'hello' });
  });
});
