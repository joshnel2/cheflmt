// Runs as the Vercel build step ("vercel-build" in package.json): creates or upgrades the "valley" Postgres schema on
// every deploy, so the database is ready before the first request. Migrations are idempotent and run under a lock.
// Needs only DATABASE_URL (or POSTGRES_URL); without it the step is skipped so deploys without Valley still work.
// Prints no connection details and no data.
import './env.js';
import { migrate, closePool, financeConfigured } from '../src/finance/db.js';
import { safeError } from '../src/finance/secure.js';

const where = process.env.VERCEL_ENV ? ` (${process.env.VERCEL_ENV})` : '';
if (!financeConfigured()) {
  console.log(`Valley schema: skipped${where}, DATABASE_URL is not set for this environment.`);
  process.exit(0);
}
try {
  await migrate();
  console.log(`Valley schema: up to date${where}.`);
  await closePool();
} catch (e) {
  console.error(`Valley schema: migration failed${where}: ${safeError(e)}`);
  process.exit(1); // fail the deploy rather than ship pages against a missing schema
}
