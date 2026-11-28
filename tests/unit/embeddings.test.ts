import { describe, expect, it } from 'vitest';
import { FakeEmbedder } from '../../src/embeddings/fake.ts';
import { VoyageEmbedder, type FetchLike } from '../../src/embeddings/voyage.ts';

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot; // both are unit vectors
}

async function vectorOf(embedder: FakeEmbedder, text: string): Promise<number[]> {
  const result = await embedder.embed(text);
  if (result.kind !== 'ok') throw new Error('expected ok');
  return result.vector;
}

describe('FakeEmbedder', () => {
  const embedder = new FakeEmbedder();

  it('returns a 1024-dimension unit vector', async () => {
    const v = await vectorOf(embedder, 'My card was charged twice');
    expect(v).toHaveLength(1024);
    expect(Math.sqrt(cosine(v, v))).toBeCloseTo(1, 6);
  });

  it('is deterministic: identical text gives an identical vector', async () => {
    expect(await vectorOf(embedder, 'Refund for order 42')).toEqual(
      await vectorOf(embedder, 'Refund for order 42'),
    );
  });

  it('scores similar wording higher than unrelated text', async () => {
    const a = await vectorOf(embedder, 'I was charged twice for order 42, please refund');
    const similar = await vectorOf(embedder, 'charged twice for order 42 refund please');
    const unrelated = await vectorOf(embedder, 'How do I enable dark mode in settings');
    expect(cosine(a, similar)).toBeGreaterThan(0.9);
    expect(cosine(a, unrelated)).toBeLessThan(0.5);
  });

  it('names its own model so fake vectors are never compared with real ones', () => {
    expect(embedder.model).toBe('fake-embed-v1');
  });
});

describe('VoyageEmbedder', () => {
  function respond(status: number, body: unknown): FetchLike {
    return () => Promise.resolve(new Response(JSON.stringify(body), { status }));
  }

  it('requests a 1024-dimension document embedding and returns the vector with its token count', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const vector = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0));
    const fetchFn: FetchLike = (url, init) => {
      calls.push({ url, init: init ?? {} });
      return Promise.resolve(
        new Response(
          JSON.stringify({ data: [{ embedding: vector, index: 0 }], usage: { total_tokens: 12 } }),
          { status: 200 },
        ),
      );
    };
    const embedder = new VoyageEmbedder({ apiKey: 'vk-test', model: 'voyage-4-lite', fetchFn });

    const result = await embedder.embed('Charged twice');

    expect(result).toMatchObject({ kind: 'ok', vector, tokens: 12 });
    expect(calls[0]!.url).toBe('https://api.voyageai.com/v1/embeddings');
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer vk-test');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      input: ['Charged twice'],
      model: 'voyage-4-lite',
      input_type: 'document',
      output_dimension: 1024,
    });
  });

  it.each([
    [429, 'rate_limited'],
    [500, 'provider_error'],
    [503, 'provider_error'],
  ])('HTTP %i is a transient %s failure', async (status, outcome) => {
    const embedder = new VoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      fetchFn: respond(status, { detail: 'nope' }),
    });
    expect(await embedder.embed('x')).toMatchObject({ kind: 'failed', outcome });
  });

  it('HTTP 401 is a permanent failure', async () => {
    const embedder = new VoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      fetchFn: respond(401, { detail: 'bad key' }),
    });
    expect(await embedder.embed('x')).toMatchObject({ kind: 'failed', outcome: 'permanent_error' });
  });

  it('rejects a vector of the wrong size instead of storing it', async () => {
    const embedder = new VoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      fetchFn: respond(200, {
        data: [{ embedding: [0.1, 0.2], index: 0 }],
        usage: { total_tokens: 1 },
      }),
    });
    expect(await embedder.embed('x')).toMatchObject({ kind: 'failed', outcome: 'permanent_error' });
  });

  it('a body that is not JSON is a failure, never a thrown error', async () => {
    const embedder = new VoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      fetchFn: () => Promise.resolve(new Response('<html>gateway error</html>', { status: 200 })),
    });
    expect(await embedder.embed('x')).toMatchObject({ kind: 'failed' });
  });

  it('a network error or timeout is transient', async () => {
    const embedder = new VoyageEmbedder({
      apiKey: 'k',
      model: 'voyage-4-lite',
      fetchFn: () => Promise.reject(new TypeError('fetch failed')),
    });
    expect(await embedder.embed('x')).toMatchObject({ kind: 'failed', outcome: 'provider_error' });
  });
});
