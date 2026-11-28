import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { pool } from '../../src/db/client.ts';
import { resetDb } from '../helpers/db.ts';

const ticket = { subject: 'Hi', body: 'Hello', customerEmail: 'a@example.com' };

beforeEach(resetDb);
afterAll(() => pool.end());

describe('submission rate limit', () => {
  it('returns 429 RATE_LIMITED with Retry-After once a client exceeds the limit', async () => {
    const app = createApp({ submitRateLimitPerMinute: 2 });

    expect((await request(app).post('/v1/tickets').send(ticket)).status).toBe(202);
    expect((await request(app).post('/v1/tickets').send(ticket)).status).toBe(202);
    const limited = await request(app).post('/v1/tickets').send(ticket);

    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('does not limit read endpoints', async () => {
    const app = createApp({ submitRateLimitPerMinute: 1 });
    for (let i = 0; i < 3; i++) {
      const res = await request(app).get('/v1/tickets').set('X-API-Key', 'test-api-key-123');
      expect(res.status).toBe(200);
    }
  });
});
