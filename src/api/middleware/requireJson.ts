import type { RequestHandler } from 'express';
import { UnsupportedMediaTypeError } from '../errors.ts';

/** For routes that take a body: anything other than JSON is a 415, not a confusing 400. */
export const requireJson: RequestHandler = (req, _res, next) => {
  if (!req.is('application/json')) {
    next(new UnsupportedMediaTypeError());
    return;
  }
  next();
};
