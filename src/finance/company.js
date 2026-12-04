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

// The company in force, cached for a minute. Also keeps valley.scope in step with it, and works out which company
// existing rows belong to whenever that has not been done for the current settings (so it happens on the first
// request after a deploy, not only when the rows are next fetched).
let resolving = null;
export async function valleyCompany() {
  if (cache && cache.until > Date.now()) return cache.value;
  const list = await companies();
  const value = { ...pickCompany(list), companies: list.length };
  await query(`INSERT INTO valley.scope (id, company_id, updated_at) VALUES (1, $1, now())
    ON CONFLICT (id) DO UPDATE SET company_id = EXCLUDED.company_id, updated_at = now() WHERE valley.scope.company_id IS DISTINCT FROM EXCLUDED.company_id`, [value.id]);
  const sc = (await query('SELECT resolved_sig, unresolved FROM valley.scope WHERE id = 1')).rows[0];
  if (sc.resolved_sig !== resolveSignature(value.id)) {
    resolving = resolving || resolveCompanies(value.id).finally(() => { resolving = null; });
    value.unresolved = await resolving;
  } else value.unresolved = sc.unresolved || {};
  cache = { until: Date.now() + 60e3, value };
  return value;
}

// ---------------------------------------------------------------- which company each row belongs to
// Fulfil refuses the company field on some models (journal items on this instance), and rows synced before the field
// was requested have none, so the company is also derived:
//   accounts       - Fulfil's company; else the company of the account's chart (the tree under its top parent): the
//                    one company its accounts name, or Valley when any account in it is named VFS / Valley Food
//                    Storage; else Valley when the account itself is named so, or listed in VALLEY_ACCOUNT_IDS.
//   journal items  - their account's company (in the view).
//   journal entries- the one company of their items' accounts.
//   invoices       - their journal entry's company, else the one company of their lines' accounts.
//   sales/purchases- the company of the invoices made from their lines, else the company every other order on the
//                    same sales channel (sales) or warehouse (purchases) belongs to.
//   and when Fulfil has only one company, anything still unplaced is that company's.
export const VALLEY_ACCOUNT_RE = /(^|[^a-z0-9])vfs([^a-z0-9]|$)|valley food storage/i;

export function accountIdRanges(v = process.env.VALLEY_ACCOUNT_IDS) {
  const out = [];
  for (const part of String(v || '').split(/[,\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (m) out.push([Number(m[1]), Number(m[2] || m[1])]);
  }
  return out;
}
const resolveSignature = (valleyId) => `v2|${valleyId ?? ''}|${accountIdRanges().map((r) => r.join('-')).join(',')}`;

// Pure: company per account id. accounts: [{ id, parent_id, name, code, company_id }]
export function deriveAccountCompanies(accounts, valleyId, ranges = accountIdRanges()) {
  const byId = new Map(accounts.map((a) => [Number(a.id), a]));
  const rootOf = (a) => {
    let cur = a;
    for (let i = 0; i < 64 && cur.parent_id && byId.has(Number(cur.parent_id)); i++) cur = byId.get(Number(cur.parent_id));
    return Number(cur.id);
  };
  const named = (a) => VALLEY_ACCOUNT_RE.test(`${a.name || ''} ${a.code || ''}`);
  const listed = (a) => ranges.some(([lo, hi]) => Number(a.id) >= lo && Number(a.id) <= hi);
  const trees = new Map();
  const roots = new Map();
  for (const a of accounts) {
    const r = rootOf(a);
    roots.set(Number(a.id), r);
    const t = trees.get(r) || { companies: new Set(), valley: false };
    if (a.company_id) t.companies.add(Number(a.company_id));
    if (named(a) || listed(a)) t.valley = true;
    trees.set(r, t);
  }
  const out = new Map();
  for (const a of accounts) {
    const t = trees.get(roots.get(Number(a.id)));
    let c = a.company_id ? Number(a.company_id) : null;
    if (!c && t.companies.size === 1) c = [...t.companies][0];
    if (!c && valleyId && t.companies.size === 0 && t.valley && trees.size > 1) c = valleyId; // a whole chart that is Valley's
    if (!c && valleyId && (named(a) || listed(a))) c = valleyId;
    out.set(Number(a.id), c);
  }
  return out;
}

// full: recompute every row (settings or accounts changed); otherwise only rows with no company yet.
export async function resolveCompanies(valleyId, { full = true } = {}) {
  const accts = (await query('SELECT id, parent_id, name, code, company_id, company_resolved FROM valley.account')).rows;
  const single = !!valleyId && (await query('SELECT count(*)::int AS n FROM valley.company')).rows[0].n === 1;
  const derived = deriveAccountCompanies(accts, valleyId);
  if (single) for (const [id, c] of derived) if (!c) derived.set(id, valleyId);
  const changed = accts.filter((a) => (derived.get(Number(a.id)) ?? null) !== (a.company_resolved === null ? null : Number(a.company_resolved)));
  if (changed.length) {
    await query(`UPDATE valley.account a SET company_resolved = x.c FROM unnest($1::bigint[], $2::bigint[]) AS x(id, c) WHERE a.id = x.id`,
      [changed.map((a) => Number(a.id)), changed.map((a) => derived.get(Number(a.id)) ?? null)]);
    full = true;
  }
  const only = (t) => (full ? 'true' : `${t}.company_resolved IS NULL`);
  const one = (expr) => `CASE WHEN count(DISTINCT ${expr}) = 1 THEN min(${expr}) END`;
  const acctCo = 'coalesce(a.company_id, a.company_resolved)';
  // Journal entries: their own company, else the one company of their items' accounts.
  await query(`UPDATE valley.move m SET company_resolved = coalesce(m.company_id, x.c) FROM (
      SELECT ml.move_id, ${one(acctCo)} AS c FROM valley.move_line ml JOIN valley.account a ON a.id = ml.account_id
      WHERE ml.move_id IN (SELECT id FROM valley.move m WHERE ${only('m')}) GROUP BY 1) x
    WHERE x.move_id = m.id AND m.company_resolved IS DISTINCT FROM coalesce(m.company_id, x.c)`);
  await query('UPDATE valley.move SET company_resolved = company_id WHERE company_id IS NOT NULL AND company_resolved IS DISTINCT FROM company_id');
  // Invoices: the journal entry (Fulfil's move field, else the entry whose origin is the invoice), then line accounts.
  await query(`UPDATE valley.invoice i SET move_resolved = m.id FROM valley.move m
    WHERE i.move_id IS NULL AND i.move_resolved IS NULL AND m.origin = 'account.invoice,' || i.id`);
  await query(`UPDATE valley.invoice i SET company_resolved = x.c FROM (
      SELECT i2.id, coalesce(i2.company_id, m.company_resolved, l.c) AS c
      FROM valley.invoice i2
        LEFT JOIN valley.move m ON m.id = coalesce(i2.move_id, i2.move_resolved)
        LEFT JOIN (SELECT il.invoice_id, ${one(acctCo)} AS c FROM valley.invoice_line il JOIN valley.account a ON a.id = il.account_id GROUP BY 1) l ON l.invoice_id = i2.id
      WHERE ${only('i2')}) x
    WHERE x.id = i.id AND i.company_resolved IS DISTINCT FROM x.c`);
  // Orders: through the invoices made from their lines (invoice line origin "sale.line,<id>" / "purchase.line,<id>").
  for (const [t, line, fk, peer] of [['sale', 'sale.line', 'sale_id', 'channel_id'], ['purchase', 'purchase.line', 'purchase_id', 'warehouse_id']]) {
    await query(`UPDATE valley.${t} s SET company_resolved = x.c FROM (
        SELECT s2.id, coalesce(s2.company_id, v.c) AS c FROM valley.${t} s2 LEFT JOIN (
          SELECT sl.${fk} AS id, ${one('coalesce(i.company_id, i.company_resolved)')} AS c
          FROM valley.invoice_line il JOIN valley.invoice i ON i.id = il.invoice_id
            JOIN valley.${t}_line sl ON sl.id = CASE WHEN split_part(il.origin, ',', 1) = '${line}' AND split_part(il.origin, ',', 2) ~ '^[0-9]+$' THEN split_part(il.origin, ',', 2)::bigint END
          GROUP BY 1) v ON v.id = s2.id
        WHERE ${only('s2')}) x
      WHERE x.id = s.id AND s.company_resolved IS DISTINCT FROM x.c`);
    // Still unknown: the company every resolved order on the same channel / warehouse belongs to.
    await query(`UPDATE valley.${t} s SET company_resolved = p.c FROM (
        SELECT ${peer} AS k, ${one('coalesce(company_id, company_resolved)')} AS c FROM valley.${t}
        WHERE ${peer} IS NOT NULL AND coalesce(company_id, company_resolved) IS NOT NULL GROUP BY 1) p
      WHERE s.${peer} = p.k AND s.company_id IS NULL AND s.company_resolved IS NULL AND p.c IS NOT NULL`);
  }
  // One company in Fulfil: whatever is still unplaced can only be that company's (Fulfil may refuse the company
  // field outright, and nothing else would place the rows).
  if (single) {
    for (const t of ['move', 'invoice', 'sale', 'purchase']) {
      await query(`UPDATE valley.${t} SET company_resolved = $1 WHERE company_id IS NULL AND company_resolved IS NULL`, [valleyId]);
    }
  }
  const counts = (await query(`SELECT
      (SELECT count(*) FROM valley.account WHERE coalesce(company_id, company_resolved) IS NULL)::int AS accounts,
      (SELECT count(*) FROM valley.invoice WHERE coalesce(company_id, company_resolved) IS NULL)::int AS invoices,
      (SELECT count(*) FROM valley.sale WHERE coalesce(company_id, company_resolved) IS NULL)::int AS sales,
      (SELECT count(*) FROM valley.purchase WHERE coalesce(company_id, company_resolved) IS NULL)::int AS purchases`)).rows[0];
  const unresolved = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
  await query('UPDATE valley.scope SET resolved_sig = $1, resolved_at = now(), unresolved = $2 WHERE id = 1', [resolveSignature(valleyId), unresolved]);
  return unresolved;
}

// After a sync run: rows that arrived since are given a company (only rows without one, unless accounts changed).
export async function refreshCompanies() {
  resetCompanyCache();
  const c = await valleyCompany();
  c.unresolved = await resolveCompanies(c.id, { full: false });
  return c;
}

const PLURAL = { accounts: 'accounts', invoices: 'invoices', sales: 'sales orders', purchases: 'purchase orders' };
export function companyMeta(c) {
  const u = c.id ? Object.entries(c.unresolved || {}).filter(([, n]) => n > 0) : [];
  const left = u.length ? `${u.map(([k, n]) => `${Number(n).toLocaleString('en-US')} ${PLURAL[k] || k}`).join(', ')} couldn't be matched to a Fulfil company yet, so they are left out. The history reload (Admin → Valley sync → Re-sync history now) usually resolves them.` : null;
  const note = [c.note, left].filter(Boolean).join(' ');
  return {
    company: c.id ? (c.name || VALLEY_NAME) : `All ${c.companies || ''} Fulfil companies combined`.replace('  ', ' '),
    company_filter: { applied: !!c.id, company_id: c.id, source: c.source, ...(u.length ? { unresolved: Object.fromEntries(u) } : {}) },
    ...(note ? { company_note: note } : {}),
  };
}
