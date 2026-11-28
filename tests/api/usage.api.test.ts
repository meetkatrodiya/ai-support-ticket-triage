import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { db, pool } from '../../src/db/client.ts';
import { llmCalls, triageResults } from '../../src/db/schema.ts';
import { createTicket } from '../../src/repo/tickets.ts';
import { resetDb } from '../helpers/db.ts';

const app = createApp();
const get = (path: string) => request(app).get(path).set('X-API-Key', 'test-api-key-123');

async function newTicketId(): Promise<string> {
  const r = await createTicket({ subject: 's', body: 'b', customerEmail: 'a@example.com' }, {});
  if (r.kind !== 'created') throw new Error('setup failed');
  return r.ticket.id;
}

async function call(at: string, fields: Partial<typeof llmCalls.$inferInsert> = {}): Promise<void> {
  await db.insert(llmCalls).values({
    purpose: 'triage',
    model: 'claude-haiku-5-5',
    inputTokens: 100,
    outputTokens: 20,
    latencyMs: 500,
    outcome: 'ok',
    createdAt: new Date(at),
    ...fields,
  });
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('GET /v1/usage', () => {
  it('totals calls and tokens per UTC day, including days with no activity', async () => {
    await call('2026-11-01T10:00:00Z');
    await call('2026-11-01T23:59:00Z', { purpose: 'reply', inputTokens: 50, outputTokens: 80 });
    await call('2026-11-03T00:30:00Z', {
      outcome: 'rate_limited',
      inputTokens: null,
      outputTokens: null,
    });

    const res = await get('/v1/usage?from=2026-11-01&to=2026-11-03');

    expect(res.status).toBe(200);
    expect(res.body.days).toEqual([
      expect.objectContaining({
        date: '2026-11-01',
        calls: 2,
        failedCalls: 0,
        inputTokens: 150,
        outputTokens: 100,
        byPurpose: {
          triage: { calls: 1, inputTokens: 100, outputTokens: 20 },
          reply: { calls: 1, inputTokens: 50, outputTokens: 80 },
          embedding: { calls: 0, inputTokens: 0, outputTokens: 0 },
        },
      }),
      expect.objectContaining({ date: '2026-11-02', calls: 0, inputTokens: 0, outputTokens: 0 }),
      expect.objectContaining({ date: '2026-11-03', calls: 1, failedCalls: 1, inputTokens: 0 }),
    ]);
    expect(res.body.totals).toMatchObject({
      calls: 3,
      failedCalls: 1,
      inputTokens: 150,
      outputTokens: 100,
    });
  });

  it('counts results served from the cache, i.e. calls we did not pay for', async () => {
    const [a, b] = [await newTicketId(), await newTicketId()];
    const row = {
      category: 'billing' as const,
      priority: 'high' as const,
      summary: 'x.',
      model: 'fake-v1',
      promptVersion: 'pv',
      createdAt: new Date('2026-11-05T12:00:00Z'),
    };
    await db.insert(triageResults).values([
      { ...row, ticketId: a, source: 'llm' },
      { ...row, ticketId: b, source: 'cache' },
    ]);

    const res = await get('/v1/usage?from=2026-11-05&to=2026-11-05');

    expect(res.body.days[0]).toMatchObject({ ticketsTriaged: 2, cacheHits: 1 });
  });

  it('defaults to the last 7 days, ending today', async () => {
    const res = await get('/v1/usage');
    expect(res.status).toBe(200);
    expect(res.body.days).toHaveLength(7);
    expect(res.body.to).toBe(new Date().toISOString().slice(0, 10));
  });

  it.each([
    ['a start after the end', '/v1/usage?from=2026-11-10&to=2026-11-01'],
    ['a range over 90 days', '/v1/usage?from=2026-01-01&to=2026-11-01'],
    ['a malformed date', '/v1/usage?from=11/01/2026&to=2026-11-03'],
    ['an impossible date', '/v1/usage?from=2026-02-30&to=2026-03-03'],
  ])('rejects %s with 400', async (_name, path) => {
    expect((await get(path)).status).toBe(400);
  });

  it('requires the API key', async () => {
    expect((await request(app).get('/v1/usage')).status).toBe(401);
  });
});
