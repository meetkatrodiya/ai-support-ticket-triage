/**
 * Typed HTTP errors. Route handlers only `throw` these; the central error handler turns every error
 * into the same JSON shape. Express 5 forwards rejected async handlers to it automatically.
 */

export interface ErrorDetail {
  readonly location: string;
  readonly path: string;
  readonly message: string;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: readonly ErrorDetail[],
    /** Sent as a Retry-After header (seconds) when set. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(details: readonly ErrorDetail[]) {
    super(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }
}

export class InvalidJsonError extends AppError {
  constructor() {
    super(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

export class UnauthorizedError extends AppError {
  constructor() {
    super(401, 'UNAUTHORIZED', 'A valid X-API-Key header is required');
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(404, 'NOT_FOUND', message);
  }
}

export class RouteNotFoundError extends AppError {
  constructor(method: string, path: string) {
    super(404, 'ROUTE_NOT_FOUND', `No route for ${method} ${path}`);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT') {
    super(409, code, message);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor() {
    super(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor() {
    super(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }
}

export class RateLimitError extends AppError {
  constructor(retryAfterSeconds: number) {
    super(429, 'RATE_LIMITED', 'Too many requests', undefined, retryAfterSeconds);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(retryAfterSeconds = 5) {
    super(
      503,
      'SERVICE_UNAVAILABLE',
      'Service temporarily unavailable',
      undefined,
      retryAfterSeconds,
    );
  }
}

export class InternalError extends AppError {
  constructor() {
    super(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
}
