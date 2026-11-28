import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { logPoolErrors, pool } from '../../src/db/client.ts';
import { createLogger } from '../../src/logger.ts';

afterAll(() => pool.end());

describe('database pool errors', () => {
  it('logs an idle connection being terminated instead of crashing the process', () => {
    const lines: string[] = [];
    const log = createLogger({
      service: 'worker',
      level: 'info',
      destination: new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    });

    logPoolErrors(log);

    // Without a listener, Node turns an 'error' event into an uncaught exception.
    expect(() =>
      pool.emit('error', new Error('terminating connection due to administrator command')),
    ).not.toThrow();
    expect(lines.join('')).toContain('db.idle_client_error');
  });
});
