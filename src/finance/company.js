// Which Fulfil company the portal reports on. The Fulfil instance holds several companies (the holding company,
// Valley Food Storage and the other operating companies), and their invoices, orders, accounts and journal items
// would otherwise be added together. The choice is written to valley.scope, which the v_* views filter on.
//
// Order of precedence:
//   1. VALLEY_COMPANY_ID (the Fulfil company.company id), when set;
//   2. the company whose party is named "Valley Food Storage" (or coded VFS);
//   3. the only company, when there is just one.
// Otherwise nothing is filtered and every payload carries a note saying the figures combine all companies.
import { query } from './db.js';
import { open } from './secure.js';

export const VALLEY_NAME = 'Valley Food Storage';
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(llc|inc|corp|co|ltd|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
const TARGET = norm(VALLEY_NAME);

let cache = null;
export const resetCompanyCache = () => { cache = null; };

async function companies() {
  const r = await query(`SELECT c.id, p.name_enc, p.code FROM valley.company c LEFT JOIN valley.party p ON p.id = c.party_id ORDER BY c.id`);
  return r.rows.map((x) => {
    let name = null;
    try { name = x.name_enc ? open(x.name_enc) : null; } catch { name = null; }
    return { id: Number(x.id), name, code: x.code || null };
  });
}

export function pickCompany(list, setting = process.env.VALLEY_COMPANY_ID) {
  const raw = String(setting ?? '').trim();
  if (raw) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return { id: null, source: 'invalid_setting', note: 'VALLEY_COMPANY_ID must be the Fulfil company id (a whole number), so figures combine every company until it is fixed.' };
    const hit = list.find((c) => c.id === id);
    return { id, name: hit?.name || null, source: 'setting', ...(list.length && !hit ? { note: `VALLEY_COMPANY_ID is ${id}, but no Fulfil company with that id has synced yet.` } : {}) };
  }
  const exact = list.filter((c) => norm(c.name) === TARGET);
  const loose = exact.length ? exact : list.filter((c) => norm(c.name).includes(TARGET) || String(c.code || '').toUpperCase() === 'VFS');
  if (loose.length === 1) return { id: loose[0].id, name: loose[0].name, source: 'detected' };
  if (list.length === 1) return { id: list[0].id, name: list[0].name, source: 'only_company' };
  if (!list.length) return { id: null, source: 'not_synced', note: 'Fulfil companies have not synced yet, so figures may combine every company.' };
  return {
    id: null, source: 'unknown',
    note: `Fulfil has ${list.length} companies and ${loose.length ? 'more than one' : 'none'} could be identified as ${VALLEY_NAME}, so these figures combine all of them. An admin can set VALLEY_COMPANY_ID to the Valley company id.`,
  };
}

// The company in force, cached for a minute. Also keeps valley.scope in step with it.
export async function valleyCompany() {
  if (cache && cache.until > Date.now()) return cache.value;
  const list = await companies();
  const value = { ...pickCompany(list), companies: list.length };
  await query(`INSERT INTO valley.scope (id, company_id, updated_at) VALUES (1, $1, now())
    ON CONFLICT (id) DO UPDATE SET company_id = EXCLUDED.company_id, updated_at = now() WHERE valley.scope.company_id IS DISTINCT FROM EXCLUDED.company_id`, [value.id]);
  cache = { until: Date.now() + 60e3, value };
  return value;
}

// For payloads: what the figures cover, without ids of other companies or their names.
export function companyMeta(c) {
  return {
    company: c.id ? (c.name || VALLEY_NAME) : `All ${c.companies || ''} Fulfil companies combined`.replace('  ', ' '),
    company_filter: { applied: !!c.id, company_id: c.id, source: c.source },
    ...(c.note ? { company_note: c.note } : {}),
  };
}
