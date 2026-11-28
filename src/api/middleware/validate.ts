import type { Request, RequestHandler } from 'express';
import type { z } from 'zod';
import { ValidationError, type ErrorDetail } from '../errors.ts';

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by `validate()`; read through `input()`, never directly. */
    validated?: unknown;
  }
}

const LOCATIONS = ['params', 'query', 'headers', 'body'] as const;
type Location = (typeof LOCATIONS)[number];

export type RequestSchemas = Partial<Record<Location, z.ZodType>>;

type Output<S extends RequestSchemas, L extends Location> = S[L] extends z.ZodType
  ? z.output<S[L]>
  : undefined;

export type ValidatedInput<S extends RequestSchemas> = {
  readonly [L in Location]: Output<S, L>;
};

export function zodIssuesToDetails(
  location: string,
  issues: readonly z.core.$ZodIssue[],
): ErrorDetail[] {
  return issues.map((issue) => ({
    location,
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

/**
 * Checks each declared part of the request against its zod schema. On failure, responds 400 with
 * every problem found (not just the first). On success, stores the parsed, coerced and typed values
 * for the handler; handlers never read raw `req.body` or `req.query`.
 */
export function validate(schemas: RequestSchemas): RequestHandler {
  return (req, _res, next) => {
    const details: ErrorDetail[] = [];
    const parsed: Partial<Record<Location, unknown>> = {};

    for (const location of LOCATIONS) {
      const schema = schemas[location];
      if (!schema) continue;
      const result = schema.safeParse(req[location] ?? {});
      if (result.success) parsed[location] = result.data;
      else details.push(...zodIssuesToDetails(location, result.error.issues));
    }

    if (details.length > 0) {
      next(new ValidationError(details));
      return;
    }
    req.validated = parsed;
    next();
  };
}

/**
 * Typed access to what `validate(schemas)` stored. Pass the same schemas object the route used, so
 * the types come from the schemas that actually ran.
 */
export function input<S extends RequestSchemas>(req: Request, _schemas: S): ValidatedInput<S> {
  if (req.validated === undefined) {
    throw new Error('input() called on a route without validate() middleware');
  }
  return req.validated as ValidatedInput<S>;
}
