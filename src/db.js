// Database access. One tiny interface over node-postgres (production) or PGlite (local tries and tests).
//   q(sql, params)  -> rows
//   one(sql, params) -> first row or null
//   tx(fn)          -> runs fn(client) inside a transaction
import { SCHEMA } from './schema.js';

let backend = null;
let migrated = false;

async function open() {
  if (backend) return backend;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  if (url.startsWith('pglite:')) {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = url.slice('pglite:'.length);
    const db = dir === 'memory' || dir === '' ? new PGlite() : new PGlite(dir);
    // Match node-postgres: bigint and numeric come back as strings.
    const parsers = { 20: (v) => String(v), 1700: (v) => String(v) };
    backend = {
      query: (text, params) => db.query(text, params, { parsers }),
      exec: (text) => db.exec(text),
      tx: (fn) => db.transaction((t) => fn({ query: (text, params) => t.query(text, params, { parsers }) })),
      close: () => db.close(),
    };
  } else {
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({
      connectionString: url,
      max: 5,
      ssl: /sslmode=disable/.test(url) || /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false },
    });
    backend = {
      query: (text, params) => pool.query(text, params),
      exec: (text) => pool.query(text),
      tx: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn({ query: (text, params) => client.query(text, params) });
          await client.query('COMMIT');
          return out;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  return backend;
}

export async function migrate() {
  const b = await open();
  await b.exec(SCHEMA);
  migrated = true;
}

async function ready() {
  const b = await open();
  if (!migrated && process.env.AUTO_MIGRATE !== 'off') {
    await b.exec(SCHEMA); // idempotent: every statement is IF NOT EXISTS
    migrated = true;
  }
  return b;
}

export async function q(text, params = []) {
  const b = await ready();
  const res = await b.query(text, params);
  return res.rows;
}

export async function one(text, params = []) {
  const rows = await q(text, params);
  return rows[0] || null;
}

export async function tx(fn) {
  const b = await ready();
  return b.tx(fn);
}

export async function closeDb() {
  if (backend) await backend.close();
  backend = null;
  migrated = false;
}
