import { hostname } from 'node:os';
import { pino, type DestinationStream, type Logger } from 'pino';

/** Identifies this process in logs, ticket_events and tickets.last_claimed_by. */
export const INSTANCE_ID = `${hostname()}:${process.pid}`;

const REDACTED = '[REDACTED]';

/** `jane.doe@example.com` -> `j***@example.com`. Anything that isn't an email is fully hidden. */
export function maskEmail(value: unknown): string {
  if (typeof value !== 'string') return REDACTED;
  const at = value.indexOf('@');
  if (at < 1) return REDACTED;
  return `${value.slice(0, 1)}***${value.slice(at)}`;
}

/**
 * Paths that must never reach the logs in clear text. Ticket subject and body are customer data and
 * may contain prompt-injection text, so they are never logged at all; raw model output goes only to
 * the llm_calls table.
 */
const REDACT_PATHS = [
  'req.headers["x-api-key"]',
  'req.headers.authorization',
  'req.headers.cookie',
  'subject',
  'body',
  '*.subject',
  '*.body',
  'customerEmail',
  '*.customerEmail',
];

export interface LoggerOptions {
  readonly service: 'api' | 'worker' | 'migrate';
  readonly level: string;
  /** Defaults to stdout. Tests pass an in-memory stream. */
  readonly destination?: DestinationStream;
}

/** JSON logs to stdout; Docker or a log shipper collects them, the app never writes files. */
export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: {
        service: options.service,
        env: process.env.NODE_ENV ?? 'development',
        version: process.env.APP_VERSION ?? process.env.npm_package_version ?? 'dev',
        instance: INSTANCE_ID,
      },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: {
        paths: REDACT_PATHS,
        censor: (value, path) => (path.at(-1) === 'customerEmail' ? maskEmail(value) : REDACTED),
      },
    },
    options.destination,
  );
}
