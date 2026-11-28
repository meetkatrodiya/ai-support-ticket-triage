import Anthropic from '@anthropic-ai/sdk';
import {
  REPLY_TOOL,
  TRIAGE_TOOL,
  buildReplyMessage,
  buildTriageMessage,
  promptParts,
} from '../prompt.ts';
import type {
  CallOptions,
  LlmCallResult,
  LlmProvider,
  LlmUsage,
  ReplyRequest,
  TicketText,
} from '../types.ts';

/** The one SDK method we use. Narrowed so tests can inject a client without network or a key. */
export interface MessagesClient {
  readonly messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal | undefined },
    ): Promise<Anthropic.Message>;
  };
}

export interface AnthropicProviderOptions {
  readonly model: string;
  readonly apiKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly client?: MessagesClient | undefined;
}

type ToolDefinition = typeof TRIAGE_TOOL | typeof REPLY_TOOL;

/** `strict: true` makes the API guarantee the tool input matches the schema (enums included). */
function toStrictTool(def: ToolDefinition): Anthropic.Tool {
  return {
    name: def.name,
    description: def.description,
    input_schema: {
      type: 'object',
      properties: def.input_schema.properties,
      required: [...def.input_schema.required],
      additionalProperties: false,
    },
    strict: true,
  };
}

/**
 * Claude Haiku via the Anthropic API.
 * - The SDK's own retries are off (maxRetries: 0): the worker owns all retries, so every attempt is
 *   visible in llm_calls and the lease budget, and a 429 isn't silently retried three times.
 * - The tool is forced and strict, so the answer is a schema-valid tool call. Forced tool calls on
 *   Haiku 5.5 skip thinking, which keeps a short classification fast and cheap.
 * - No temperature: Haiku 5.5 rejects non-default sampling values.
 * The output still goes through parseTriageOutput: the API guarantee is a second layer, not the gate.
 */
export class AnthropicProvider implements LlmProvider {
  readonly model: string;
  private readonly client: MessagesClient;

  constructor(options: AnthropicProviderOptions) {
    this.model = options.model;
    this.client =
      options.client ??
      new Anthropic({ apiKey: options.apiKey, maxRetries: 0, timeout: options.timeoutMs });
  }

  triage(ticket: TicketText, options?: CallOptions): Promise<LlmCallResult> {
    return this.call(
      TRIAGE_TOOL,
      promptParts.triageSystem,
      buildTriageMessage(ticket, options?.previousIssues),
      promptParts.params.triageMaxTokens,
      options,
    );
  }

  suggestReply(request: ReplyRequest, options?: CallOptions): Promise<LlmCallResult> {
    return this.call(
      REPLY_TOOL,
      promptParts.replySystem,
      buildReplyMessage(request),
      promptParts.params.replyMaxTokens,
      options,
    );
  }

  private async call(
    tool: ToolDefinition,
    system: string,
    userMessage: string,
    maxTokens: number,
    options: CallOptions | undefined,
  ): Promise<LlmCallResult> {
    const startedAt = performance.now();
    try {
      const response = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: maxTokens,
          system,
          tools: [toStrictTool(tool)],
          tool_choice: { type: 'tool', name: tool.name },
          output_config: { effort: promptParts.params.effort },
          messages: [{ role: 'user', content: userMessage }],
        },
        { signal: options?.signal },
      );
      return interpretMessage(response, tool.name, performance.now() - startedAt);
    } catch (err) {
      return classifyError(err, performance.now() - startedAt);
    }
  }
}

function usageOf(message: Anthropic.Message): LlmUsage {
  return { inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens };
}

function textOf(message: Anthropic.Message): string | null {
  const text = message.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  return text.length > 0 ? text : null;
}

/**
 * Turns a successful HTTP response into a result. "The model answered" is not "the answer is
 * usable": a refusal, a response cut off at max_tokens (its tool input may be partial), or an
 * answer without the tool call are all invalid output, which the worker retries and then sends to
 * manual review. Always checks stop_reason before reading content.
 */
export function interpretMessage(
  message: Anthropic.Message,
  toolName: string,
  latencyMs: number,
): LlmCallResult {
  const usage = usageOf(message);
  const invalid = (reason: string): LlmCallResult => ({
    kind: 'invalid_output',
    reason,
    raw: textOf(message),
    usage,
    latencyMs,
  });

  const stop = message.stop_reason;
  if (stop === 'refusal') return invalid('model refused to answer (stop_reason: refusal)');
  if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') {
    return invalid(`response was cut off (stop_reason: ${stop})`);
  }

  const call = message.content.find(
    (block): block is Anthropic.ToolUseBlock =>
      block.type === 'tool_use' && block.name === toolName,
  );
  if (!call) return invalid(`no ${toolName} tool call in the response`);
  return { kind: 'ok', output: call.input, usage, latencyMs };
}

/** Retry-After as seconds or an HTTP date; retry-after-ms when the API sends it. */
function retryAfterMs(headers: Headers | undefined): number | undefined {
  const ms = headers?.get('retry-after-ms');
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const value = headers?.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

interface HttpErrorInfo {
  readonly status: number;
  readonly headers: Headers | undefined;
}

/** Status and headers of an HTTP error from the API, read as unknown and narrowed. */
function httpErrorInfo(err: unknown): HttpErrorInfo | null {
  if (!(err instanceof Anthropic.APIError)) return null;
  const { status, headers } = err as { status: unknown; headers: unknown };
  if (typeof status !== 'number') return null;
  return { status, headers: headers instanceof Headers ? headers : undefined };
}

/** Problems with this particular request: retrying it can't help, so the ticket fails. */
const PERMANENT_STATUSES = new Set([400, 413, 422]);

/**
 * Problems with the account or configuration (revoked key, no permission, billing, misspelt model).
 * They aren't the ticket's fault and affect every ticket, so they're treated as transient: tickets go
 * back to the queue, the circuit breaker opens and stops claiming, and nothing is lost while someone
 * fixes the configuration. Marking each ticket `failed` would need a mass requeue afterwards.
 */
const ACCOUNT_STATUSES = new Set([401, 402, 403, 404]);

/**
 * Maps SDK errors to retry decisions, using the SDK's typed classes (most specific first) rather
 * than message text. Anything unrecognised is treated as transient: retrying later is safe, while
 * marking a ticket permanently failed on an unknown error would give up too early.
 */
export function classifyError(err: unknown, latencyMs: number): LlmCallResult {
  const message = err instanceof Error ? err.message : String(err);

  // Our own per-call timeout aborts the request; the SDK reports that as a user abort.
  if (
    err instanceof Anthropic.APIUserAbortError ||
    err instanceof Anthropic.APIConnectionTimeoutError
  ) {
    return { kind: 'transient', outcome: 'timeout', error: message, latencyMs };
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { kind: 'transient', outcome: 'provider_error', error: message, latencyMs };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return {
      kind: 'transient',
      outcome: 'rate_limited',
      error: message,
      retryAfterMs: retryAfterMs(err.headers),
      latencyMs,
    };
  }
  const http = httpErrorInfo(err);
  if (http) {
    if (PERMANENT_STATUSES.has(http.status)) {
      return { kind: 'permanent', error: `${http.status}: ${message}`, latencyMs };
    }
    if (ACCOUNT_STATUSES.has(http.status)) {
      return {
        kind: 'transient',
        outcome: 'provider_error',
        error: `${http.status} account or configuration error: ${message}`,
        latencyMs,
      };
    }
    // 408, 409, 5xx and 529 (overloaded)
    return {
      kind: 'transient',
      outcome: 'provider_error',
      error: `${http.status}: ${message}`,
      retryAfterMs: retryAfterMs(http.headers),
      latencyMs,
    };
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return { kind: 'transient', outcome: 'timeout', error: message, latencyMs };
  }
  return { kind: 'transient', outcome: 'provider_error', error: message, latencyMs };
}
