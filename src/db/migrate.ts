import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { db, pool } from './client.ts';

/**
 * Applies the committed SQL migrations in ./drizzle. Safe to run repeatedly: drizzle records applied
 * migrations in its own table and skips them. Docker runs this before starting the API.
 */
async function main() {
  const migrationsFolder = path.resolve(process.cwd(), 'drizzle');
  await migrate(db, { migrationsFolder });
  console.log(`Migrations applied from ${migrationsFolder}`);
}

main()
  .catch((err: unknown) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
