import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from 'pino';
import { config } from '../config.ts';
import * as schema from './schema.ts';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  // Fail fast instead of hanging when the database is unreachable; the API maps this to 503.
  connectionTimeoutMillis: 5_000,
});

export const db = drizzle({ client: pool, schema });

/**
 * When the database restarts or drops connections, idle pooled clients receive an error and the pool
 * emits 'error'. Without a listener Node treats that as an uncaught exception and the process
 * crashes. With one, the pool just discards the broken client and opens a new one on the next query.
 * Every entrypoint calls this at startup.
 */
export function logPoolErrors(log: Logger): void {
  pool.on('error', (err) => {
    log.warn({ err }, 'db.idle_client_error');
  });
}

export type Db = typeof db;
/** A transaction handle; repo functions accept either `db` or a transaction. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;
