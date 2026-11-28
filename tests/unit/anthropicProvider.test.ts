import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  AnthropicProvider,
  classifyError,
  interpretMessage,
  type MessagesClient,
} from '../../src/llm/providers/anthropic.ts';
import { REPLY_TOOL, TRIAGE_TOOL } from '../../src/llm/prompt.ts';

const usage = { input_tokens: 420, output_tokens: 35 };

/** Builds just enough of a Message for the interpreter; the SDK type has many unrelated fields. */
function message(fields: { stop_reason: string; content: unknown[] }): Anthropic.Message {
  return { ...fields, usage } as unknown as Anthropic.Message;
}

const toolUse = (input: unknown) => ({
  type: 'tool_use',
  id: 'toolu_1',
  name: TRIAGE_TOOL.name,
  input,
});

describe('interpretMessage', () => {
  it('returns the tool input as unvalidated output, with usage', () => {
    const input = { category: 'billing', priority: 'high', summary: 'x' };
    const result = interpretMessage(
      message({ stop_reason: 'tool_use', content: [toolUse(input)] }),
      TRIAGE_TOOL.name,
      50,
    );
    expect(result).toEqual({
      kind: 'ok',
      output: input,
      usage: { inputTokens: 420, outputTokens: 35 },
      latencyMs: 50,
    });
  });

  it('finds the tool call even after thinking blocks', () => {
    const result = interpretMessage(
      message({
        stop_reason: 'tool_use',
        content: [{ type: 'thinking', thinking: '', signature: 's' }, toolUse({ a: 1 })],
      }),
      TRIAGE_TOOL.name,
      1,
    );
    expect(result.kind).toBe('ok');
  });

  it('treats a refusal as invalid output', () => {
    const result = interpretMessage(
      message({ stop_reason: 'refusal', content: [] }),
      TRIAGE_TOOL.name,
      1,
    );
    expect(result).toMatchObject({
      kind: 'invalid_output',
      reason: expect.stringContaining('refused'),
    });
  });

  it('treats a response cut off at max_tokens as invalid output, even with a partial tool call', () => {
    const result = interpretMessage(
      message({ stop_reason: 'max_tokens', content: [toolUse({ category: 'bil' })] }),
      TRIAGE_TOOL.name,
      1,
    );
    expect(result).toMatchObject({
      kind: 'invalid_output',
      reason: expect.stringContaining('max_tokens'),
    });
  });

  it('treats a plain-text answer with no tool call as invalid output and keeps the text', () => {
    const result = interpretMessage(
      message({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'billing, high' }] }),
      TRIAGE_TOOL.name,
      1,
    );
    expect(result).toMatchObject({ kind: 'invalid_output', raw: 'billing, high' });
  });
});

describe('classifyError', () => {
  const headers = (h: Record<string, string> = {}) => new Headers(h);

  it('rate limit: transient, honouring Retry-After seconds', () => {
    const err = new Anthropic.RateLimitError(
      429,
      {},
      'rate limited',
      headers({ 'retry-after': '12' }),
    );
    expect(classifyError(err, 5)).toMatchObject({
      kind: 'transient',
      outcome: 'rate_limited',
      retryAfterMs: 12_000,
    });
  });

  it('overloaded and other 5xx: transient provider errors', () => {
    const overloaded = new Anthropic.InternalServerError(529, {}, 'overloaded', headers());
    const unavailable = new Anthropic.InternalServerError(503, {}, 'unavailable', headers());
    expect(classifyError(overloaded, 1)).toMatchObject({
      kind: 'transient',
      outcome: 'provider_error',
    });
    expect(classifyError(unavailable, 1)).toMatchObject({
      kind: 'transient',
      outcome: 'provider_error',
    });
  });

  it('timeouts: transient timeout, whether from the SDK or our abort signal', () => {
    expect(classifyError(new Anthropic.APIConnectionTimeoutError(), 1)).toMatchObject({
      kind: 'transient',
      outcome: 'timeout',
    });
    expect(classifyError(new Anthropic.APIUserAbortError(), 1)).toMatchObject({
      kind: 'transient',
      outcome: 'timeout',
    });
  });

  it('network failures: transient provider errors', () => {
    const err = new Anthropic.APIConnectionError({ message: 'ECONNRESET' });
    expect(classifyError(err, 1)).toMatchObject({ kind: 'transient', outcome: 'provider_error' });
  });

  it.each([
    ['bad request', new Anthropic.BadRequestError(400, {}, 'bad', headers())],
    ['too large', new Anthropic.UnprocessableEntityError(422, {}, 'unprocessable', headers())],
  ])('%s (a problem with this request): permanent', (_name, err) => {
    expect(classifyError(err, 1)).toMatchObject({ kind: 'permanent' });
  });

  it.each([
    ['invalid key', new Anthropic.AuthenticationError(401, {}, 'auth', headers())],
    ['no permission', new Anthropic.PermissionDeniedError(403, {}, 'denied', headers())],
    ['unknown model', new Anthropic.NotFoundError(404, {}, 'model', headers())],
  ])(
    '%s (an account or configuration problem): transient, so tickets wait instead of failing',
    (_name, err) => {
      expect(classifyError(err, 1)).toMatchObject({ kind: 'transient', outcome: 'provider_error' });
    },
  );

  it('anything unexpected: transient, so the ticket is retried rather than lost', () => {
    expect(classifyError(new TypeError('boom'), 1)).toMatchObject({ kind: 'transient' });
  });
});

describe('AnthropicProvider request', () => {
  function capture(response: Anthropic.Message) {
    const calls: { params: Anthropic.MessageCreateParamsNonStreaming; signal?: AbortSignal }[] = [];
    const client: MessagesClient = {
      messages: {
        create: (params, options) => {
          calls.push({ params, signal: options?.signal ?? undefined });
          return Promise.resolve(response);
        },
      },
    };
    return { client, calls };
  }

  it('forces the strict triage tool, sends the ticket in delimiters and no sampling params', async () => {
    const { client, calls } = capture(
      message({ stop_reason: 'tool_use', content: [toolUse({ category: 'other' })] }),
    );
    const provider = new AnthropicProvider({ client, model: 'claude-haiku-5-5' });
    const signal = new AbortController().signal;

    const result = await provider.triage({ subject: 'Hi', body: 'Hello there' }, { signal });

    expect(result.kind).toBe('ok');
    const { params } = calls[0]!;
    expect(params.model).toBe('claude-haiku-5-5');
    expect(params.tool_choice).toEqual({ type: 'tool', name: TRIAGE_TOOL.name });
    expect(params.tools).toEqual([
      expect.objectContaining({ name: TRIAGE_TOOL.name, strict: true }),
    ]);
    expect(params).not.toHaveProperty('temperature');
    expect(params.max_tokens).toBeGreaterThanOrEqual(1024);
    expect(JSON.stringify(params.messages)).toContain('<ticket>');
    expect(calls[0]!.signal).toBe(signal);
  });

  it('uses the reply tool for suggested replies', async () => {
    const { client, calls } = capture(
      message({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 't', name: REPLY_TOOL.name, input: { reply: 'Hi' } }],
      }),
    );
    const provider = new AnthropicProvider({ client, model: 'claude-haiku-5-5' });

    const result = await provider.suggestReply({
      subject: 'Hi',
      body: 'Hello',
      triage: { category: 'other', priority: 'low', summary: 'Greeting.' },
    });

    expect(result).toMatchObject({ kind: 'ok', output: { reply: 'Hi' } });
    expect(calls[0]!.params.tool_choice).toEqual({ type: 'tool', name: REPLY_TOOL.name });
  });

  it('returns a classified failure instead of throwing', async () => {
    const client: MessagesClient = {
      messages: {
        create: () =>
          Promise.reject(new Anthropic.RateLimitError(429, {}, 'slow down', new Headers())),
      },
    };
    const provider = new AnthropicProvider({ client, model: 'claude-haiku-5-5' });
    const result = await provider.triage({ subject: 'Hi', body: 'Hello' });
    expect(result).toMatchObject({ kind: 'transient', outcome: 'rate_limited' });
  });
});
