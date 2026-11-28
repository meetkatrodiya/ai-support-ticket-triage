import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { config } from '../config.ts';
import * as schema from './schema.ts';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  // Fail fast instead of hanging when the database is unreachable; the API maps this to 503.
  connectionTimeoutMillis: 5_000,
});

export const db = drizzle({ client: pool, schema });

export type Db = typeof db;
/** A transaction handle; repo functions accept either `db` or a transaction. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;
