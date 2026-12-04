// Postgres (Neon) connection for Valley data. Business data only: personal data stays in each person's encrypted
// file in the repo. The connection string comes only from the environment (DATABASE_URL, set by the Neon
// integration in Vercel) and every connection to a non-local host uses verified TLS.
import pg from 'pg';
import { MIGRATIONS, modelTableStatements } from './schema.js';
import { safeError } from './secure.js';

// Numeric and bigint come back as strings by default; amounts stay exact as strings, ids become numbers.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));   // int8
pg.types.setTypeParser(1082, (v) => v);                               // date stays 'YYYY-MM-DD'

let pool = null;
let poolUrl = null;

export function databaseUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
}

export const financeConfigured = () => !!databaseUrl();

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function connectionConfig(url = databaseUrl()) {
  if (!url) {
    const e = new Error('Valley data is not set up yet (no DATABASE_URL).');
    e.code = 'NO_DATABASE';
    throw e;
  }
  const u = new URL(url);
  const local = LOCAL.has(u.hostname);
  // sslmode in the URL is dropped: TLS is decided here, never weakened by the URL.
  u.searchParams.delete('sslmode');
  u.searchParams.delete('ssl');
  u.searchParams.delete('channel_binding');
  return {
    connectionString: u.toString(),
    ssl: local ? false : { rejectUnauthorized: true },
    max: Number(process.env.FINANCE_DB_POOL || 3),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 15000,
    statement_timeout: 120000,
    application_name: 'cheflmt-valley',
  };
}

export function getPool() {
  const url = databaseUrl();
  if (pool && poolUrl === url) return pool;
  pool = new pg.Pool(connectionConfig(url));
  poolUrl = url;
  // Never log the error object itself: pg errors can carry row values.
  pool.on('error', (e) => console.error('valley db pool error:', safeError(e)));
  return pool;
}

export async function query(text, params = []) {
  return getPool().query(text, params);
}

export async function tx(fn) {
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function closePool() {
  if (pool) await pool.end().catch(() => {});
  pool = null;
  poolUrl = null;
}

// ---------------------------------------------------------------- migrations
let migrated = null;
export function migrate() {
  if (!migrated) {
    migrated = (async () => {
      await query('CREATE SCHEMA IF NOT EXISTS valley');
      await query(`CREATE TABLE IF NOT EXISTS valley.schema_migrations (id integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Set((await query('SELECT id FROM valley.schema_migrations')).rows.map((r) => r.id));
      for (const m of MIGRATIONS) {
        if (done.has(m.id)) continue;
        await tx(async (c) => {
          // Two cold starts can race; the lock makes the second wait and then skip.
          await c.query('LOCK TABLE valley.schema_migrations IN EXCLUSIVE MODE');
          const again = await c.query('SELECT 1 FROM valley.schema_migrations WHERE id = $1', [m.id]);
          if (again.rowCount) return;
          await c.query(m.sql);
          await c.query('INSERT INTO valley.schema_migrations (id) VALUES ($1)', [m.id]);
        });
      }
      await tx(async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(hashtext('valley-model-tables'))");
        for (const s of modelTableStatements()) await c.query(s);
      });
      // Data step: give existing rows their company (accounts from the chart, documents through their journal entry,
      // invoice lines or orders) whenever that hasn't been done for the current settings. Runs once per deploy/setting
      // change; a failure is reported and retried on the next request rather than blocking the schema.
      try {
        const { valleyCompany } = await import('./company.js');
        await valleyCompany();
      } catch (e) {
        console.error('[valley] company backfill failed:', safeError(e));
      }
    })().catch((e) => { migrated = null; throw e; });
  }
  return migrated;
}

// ---------------------------------------------------------------- a lease so overlapping cron runs don't collide
// (session advisory locks don't survive Neon's pooled connections, so this is a row with an expiry).
export async function acquireLease(name, holder, seconds) {
  const r = await query(
    `INSERT INTO valley.sync_lease (name, holder, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE valley.sync_lease.expires_at < now() OR valley.sync_lease.holder = EXCLUDED.holder
     RETURNING holder`,
    [name, holder, seconds],
  );
  return r.rowCount === 1;
}

export async function releaseLease(name, holder) {
  await query('DELETE FROM valley.sync_lease WHERE name = $1 AND holder = $2', [name, holder]);
}
