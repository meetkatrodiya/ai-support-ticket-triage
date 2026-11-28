import { Router, type RequestHandler } from 'express';
import { usageReport } from '../../repo/usage.ts';
import { input, validate } from '../middleware/validate.ts';
import * as schemas from './schemas.ts';

/** GET /v1/usage: model calls and tokens per UTC day (optional extra: usage tracking). */
export function usageRoutes(auth: RequestHandler): Router {
  const router = Router();
  router.get('/usage', auth, validate(schemas.usageQuery), async (req, res) => {
    const { query } = input(req, schemas.usageQuery);
    res.json(await usageReport(query.from, query.to));
  });
  return router;
}
