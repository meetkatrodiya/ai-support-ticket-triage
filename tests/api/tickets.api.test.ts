import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.ts';
import { db, pool } from '../../src/db/client.ts';
import { tickets, triageResults } from '../../src/db/schema.ts';
import type { Category, Priority, TicketStatus } from '../../src/domain/enums.ts';
import { resetDb } from '../helpers/db.ts';

const API_KEY = 'test-api-key-123';
const app = createApp();

const valid = {
  subject: 'Charged twice',
  body: 'My card was charged twice for order 42.',
  customerEmail: 'Jane@Example.com',
};

function submit(payload: unknown = valid) {
  return request(app)
    .post('/v1/tickets')
    .send(payload as object);
}

function get(path: string) {
  return request(app).get(path).set('X-API-Key', API_KEY);
}

/** Creates a ticket through the API and optionally marks it triaged, as a worker would. */
async function seed(
  overrides: {
    status?: TicketStatus;
    category?: Category;
    priority?: Priority;
    subject?: string;
  } = {},
): Promise<string> {
  const res = await submit({ ...valid, subject: overrides.subject ?? valid.subject });
  const id = res.body.id as string;
  if (overrides.status) {
    await db.update(tickets).set({ status: overrides.status }).where(eq(tickets.id, id));
  }
  if (overrides.category && overrides.priority) {
    await db.insert(triageResults).values({
      ticketId: id,
      category: overrides.category,
      priority: overrides.priority,
      summary: 'Customer reports a duplicate charge.',
      model: 'fake-v1',
      promptVersion: 'pv-test',
      source: 'llm',
    });
  }
  return id;
}

beforeEach(resetDb);
afterAll(() => pool.end());

describe('POST /v1/tickets', () => {
  it('accepts a ticket with 202, its id, status and a Location header', async () => {
    const res = await submit();
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: expect.any(String), status: 'queued' });
    expect(res.headers.location).toBe(`/v1/tickets/${res.body.id}`);
  });

  it('stores the email trimmed and lowercased', async () => {
    const res = await submit({ ...valid, customerEmail: '  Jane@Example.COM ' });
    const [row] = await db.select().from(tickets).where(eq(tickets.id, res.body.id));
    expect(row?.customerEmail).toBe('jane@example.com');
  });

  it('rejects missing and malformed fields with 400 and field-level details', async () => {
    const res = await submit({ subject: '', body: 'x', customerEmail: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = (res.body.error.details as { path: string }[]).map((d) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['subject', 'customerEmail']));
  });

  it('rejects a NUL character in the subject or body with 400 (Postgres cannot store it)', async () => {
    const inBody = await submit({ ...valid, body: 'abc\u0000def' });
    const onlyNul = await submit({ ...valid, body: '\u0000' });
    const inSubject = await submit({ ...valid, subject: 'Hi\u0000there' });
    for (const res of [inBody, onlyNul, inSubject]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(inSubject.body.error.details[0].path).toBe('subject');
  });

  it('rejects unknown fields so client typos are caught', async () => {
    const res = await submit({ ...valid, priority: 'urgent' });
    expect(res.status).toBe(400);
  });

  it('rejects a body longer than the limit', async () => {
    const res = await submit({ ...valid, body: 'x'.repeat(10_001) });
    expect(res.status).toBe(400);
  });

  it('rejects a non-JSON content type with 415', async () => {
    const res = await request(app).post('/v1/tickets').type('text/plain').send('hello');
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects an unsupported charset with 415 instead of a 500', async () => {
    const res = await request(app)
      .post('/v1/tickets')
      .set('Content-Type', 'application/json; charset=latin1')
      .send(JSON.stringify(valid));
    expect(res.status).toBe(415);
  });

  it('rejects malformed JSON with 400 INVALID_JSON', async () => {
    const res = await request(app)
      .post('/v1/tickets')
      .set('Content-Type', 'application/json')
      .send('{"subject": ');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects a payload over 64kb with 413', async () => {
    const res = await submit({ ...valid, body: 'x'.repeat(70_000) });
    expect(res.status).toBe(413);
  });

  it('returns the original ticket when a request is retried with the same Idempotency-Key', async () => {
    const first = await submit().set('Idempotency-Key', 'retry-1');
    const second = await submit().set('Idempotency-Key', 'retry-1');
    expect(second.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
  });

  it('rejects a reused Idempotency-Key with different content with 409', async () => {
    await submit().set('Idempotency-Key', 'retry-1');
    const res = await submit({ ...valid, body: 'Something else' }).set(
      'Idempotency-Key',
      'retry-1',
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('authentication', () => {
  it('requires the API key for reading tickets', async () => {
    const res = await request(app).get('/v1/tickets');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a wrong API key', async () => {
    const res = await request(app).get('/v1/tickets').set('X-API-Key', 'wrong-key-000');
    expect(res.status).toBe(401);
  });
});

describe('GET /v1/tickets/:id', () => {
  it('returns the ticket with a null triage result while it is queued', async () => {
    const id = await seed();
    const res = await get(`/v1/tickets/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      subject: valid.subject,
      status: 'queued',
      attempts: 0,
      triage: null,
    });
    expect(res.body).not.toHaveProperty('lockToken');
    expect(res.body).not.toHaveProperty('embedding');
  });

  it('includes the triage result once the ticket is triaged', async () => {
    const id = await seed({ status: 'triaged', category: 'billing', priority: 'high' });
    const res = await get(`/v1/tickets/${id}`);
    expect(res.body.triage).toMatchObject({ category: 'billing', priority: 'high', source: 'llm' });
  });

  it('returns 400 for an id that is not a UUID', async () => {
    const res = await get('/v1/tickets/123');
    expect(res.status).toBe(400);
  });

  it('returns 404 for an unknown ticket', async () => {
    const res = await get(`/v1/tickets/${randomUUID()}`);
    expect(res.status).toBe(404);
  });
});

describe('GET /v1/tickets', () => {
  it('lists newest first without the body text', async () => {
    const older = await seed({ subject: 'older' });
    const newer = await seed({ subject: 'newer' });
    const res = await get('/v1/tickets');
    expect(res.status).toBe(200);
    expect(res.body.data.map((t: { id: string }) => t.id)).toEqual([newer, older]);
    expect(res.body.data[0]).not.toHaveProperty('body');
  });

  it('filters by status, category and priority', async () => {
    const match = await seed({ status: 'triaged', category: 'billing', priority: 'urgent' });
    await seed({ status: 'triaged', category: 'technical', priority: 'urgent' });
    await seed({ status: 'triaged', category: 'billing', priority: 'low' });
    await seed();
    const res = await get('/v1/tickets?status=triaged&category=billing&priority=urgent');
    expect(res.body.data.map((t: { id: string }) => t.id)).toEqual([match]);
  });

  it('pages through results with a cursor and no duplicates or gaps', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await seed({ subject: `t${i}` }));

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = cursor ? `/v1/tickets?limit=2&cursor=${cursor}` : '/v1/tickets?limit=2';
      const res = await get(url);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((t: { id: string }) => t.id));
      cursor = res.body.nextCursor as string | null;
    } while (cursor);

    expect(seen).toEqual([...ids].reverse());
  });

  it('sorts by priority with urgent first, listing only triaged tickets', async () => {
    const low = await seed({ status: 'triaged', category: 'other', priority: 'low' });
    const urgent = await seed({ status: 'triaged', category: 'other', priority: 'urgent' });
    const high = await seed({ status: 'triaged', category: 'other', priority: 'high' });
    await seed();
    const res = await get('/v1/tickets?sort=priority');
    expect(res.body.data.map((t: { id: string }) => t.id)).toEqual([urgent, high, low]);
  });

  it('rejects unknown filter values and unknown parameters with 400', async () => {
    expect((await get('/v1/tickets?priority=critical')).status).toBe(400);
    expect((await get('/v1/tickets?priorty=high')).status).toBe(400);
    expect((await get('/v1/tickets?limit=500')).status).toBe(400);
  });

  it('rejects a tampered cursor with 400', async () => {
    expect((await get('/v1/tickets?cursor=not-a-real-cursor')).status).toBe(400);
  });
});

describe('POST /v1/tickets/:id/requeue', () => {
  it('requeues a needs_review ticket', async () => {
    const id = await seed({ status: 'needs_review' });
    const res = await request(app).post(`/v1/tickets/${id}/requeue`).set('X-API-Key', API_KEY);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id, status: 'queued' });
  });

  it('returns 409 for a ticket that is not needs_review or failed', async () => {
    const id = await seed();
    const res = await request(app).post(`/v1/tickets/${id}/requeue`).set('X-API-Key', API_KEY);
    expect(res.status).toBe(409);
  });
});

describe('GET /v1/tickets/:id/events', () => {
  it('returns the timeline oldest first', async () => {
    const id = await seed({ status: 'needs_review' });
    await request(app).post(`/v1/tickets/${id}/requeue`).set('X-API-Key', API_KEY);
    const res = await get(`/v1/tickets/${id}/events`);
    expect(res.status).toBe(200);
    expect(
      res.body.data.map((e: { reason: string; toStatus: string }) => [e.reason, e.toStatus]),
    ).toEqual([
      ['created', 'queued'],
      ['requeued', 'queued'],
    ]);
  });
});

describe('routing', () => {
  it('returns 404 ROUTE_NOT_FOUND for unknown paths, including unknown versions', async () => {
    const res = await get('/v2/tickets');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('serves an unversioned health check without an API key', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'ok' });
  });
});
