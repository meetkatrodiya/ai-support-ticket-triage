import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { db } from '../db/client.ts';

/** Unversioned on purpose: load balancers and Compose health checks shouldn't follow API versions. */
export function healthRouter(): Router {
  const router = Router();
  router.get('/health', async (_req, res) => {
    try {
      await db.execute(sql`select 1`);
      res.json({ status: 'ok', database: 'ok' });
    } catch {
      res.status(503).json({ status: 'degraded', database: 'unreachable' });
    }
  });
  return router;
}
