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

  it('includes the service name on every line', () => {
    const { log, output } = captureLogger();
    log.info('hello');
    expect(JSON.parse(output())).toMatchObject({ service: 'api', msg: 'hello' });
  });
});
