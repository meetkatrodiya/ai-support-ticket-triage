import type { RequestHandler } from 'express';
import { RouteNotFoundError } from '../errors.ts';

/** After all routers: unmatched paths, including unknown API versions like /v2, get a JSON 404. */
export const notFound: RequestHandler = (req, _res, next) => {
  next(new RouteNotFoundError(req.method, req.path));
};
