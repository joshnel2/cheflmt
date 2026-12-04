// The Fulfil → Postgres sync for Valley.
//
// Jobs (each stops cleanly at its deadline and carries on next run):
//   sync     - every 10 minutes: incremental changes for every model, then backfill work with the time left.
//              The first runs ARE the backfill: each model is pulled from FULFIL_BACKFILL_FROM (default 2026-07-01),
//              plus every still-open order/invoice/PO/shipment whatever its date, in id order, checkpointed per page.
//   nightly  - account balances (as of today, and the opening balance the day before the backfill starts),
//              inventory on hand and value per warehouse, AR/AP aging.
//   weekly   - drops rows deleted in Fulfil in the last 45 days.
//
// Nothing here logs record contents: progress and errors (sanitized) go to valley.sync_state / valley.sync_run.
import crypto from 'node:crypto';
import { query, tx, migrate, acquireLease, releaseLease } from './db.js';
import { MODELS, BACKFILL_FROM_DEFAULT, backfillDomains, fieldsOf } from './models.js';
import { FulfilClient, FulfilError, namesField } from './fulfil.js';
import { seal, safeError } from './secure.js';
import { valleyCompany, refreshCompanies } from './company.js';

const PAGE = Number(process.env.FULFIL_PAGE_SIZE || 500);
const OVERLAP_MS = 10 * 60 * 1000;   // re-read the last 10 minutes of changes each pass (late commits)
const RECONCILE_DAYS = 45;
const INACTIVE = { active_test: false };

export const backfillFrom = () => {
  const v = (process.env.FULFIL_BACKFILL_FROM || BACKFILL_FROM_DEFAULT).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('FULFIL_BACKFILL_FROM must be YYYY-MM-DD');
  return v;
};

// Valley's books run on US Eastern time.
export const todayET = (t = new Date()) => t.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

// ---------------------------------------------------------------- converting a Fulfil record to a row
const m2o = (v) => {
  if (v === null || v === undefined || v === false) return null;
  if (typeof v === 'number') return v;
  if (Array.isArray(v)) return v.length ? Number(v[0]) : null;
  if (typeof v === 'object' && v.id !== undefined) return Number(v.id);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function convert(kind, v) {
  if (v === undefined || v === null || (v === false && kind !== 'bool')) return null;
  switch (kind) {
    case 'text': return typeof v === 'object' ? JSON.stringify(v) : String(v);
    case 'int': return m2o(v);
    case 'num': { const s = String(v).trim(); return s === '' || !Number.isFinite(Number(s)) ? null : s; }
    case 'date': return String(v).slice(0, 10) || null;
    case 'ts': return new Date(v).toISOString();
    case 'bool': return !!v;
    case 'ids': return Array.isArray(v) ? v.map(m2o).filter((x) => x !== null) : null;
    case 'ref': return typeof v === 'object' ? (v.model && v.id ? `${v.model},${v.id}` : JSON.stringify(v)) : String(v);
    case 'enc': return seal(typeof v === 'object' ? JSON.stringify(v) : String(v));
    default: return null;
  }
}

function rowOf(spec, rec, skip) {
  const row = { id: Number(rec.id), create_date: rec.create_date ? new Date(rec.create_date).toISOString() : null, write_date: rec.write_date ? new Date(rec.write_date).toISOString() : null };
  for (const c of spec.cols) row[c.col] = skip.has(c.field) ? null : convert(c.kind, rec[c.field]);
  if (spec.keepRaw) row.raw_enc = seal(rec);
  return row;
}

async function upsert(client, spec, rows) {
  if (!rows.length) return 0;
  const cols = ['id', 'create_date', 'write_date', ...spec.cols.map((c) => c.col), ...(spec.keepRaw ? ['raw_enc'] : [])];
  const params = [];
  const values = rows.map((r) => `(${cols.map((c) => { params.push(r[c]); return `$${params.length}`; }).join(',')}, now())`);
  const set = cols.filter((c) => c !== 'id').map((c) => `${c} = EXCLUDED.${c}`).concat('synced_at = now()').join(', ');
  await client.query(`INSERT INTO valley.${spec.table} (${cols.join(',')}, synced_at) VALUES ${values.join(',')} ON CONFLICT (id) DO UPDATE SET ${set}`, params);
  return rows.length;
}

// ---------------------------------------------------------------- state
async function ensureStates() {
  const from = backfillFrom();
  for (const m of MODELS) {
    await query(`INSERT INTO valley.sync_state (model, backfill_from) VALUES ($1, $2) ON CONFLICT (model) DO NOTHING`, [m.key, from]);
  }
  const r = await query('SELECT * FROM valley.sync_state');
  return new Map(r.rows.map((s) => [s.model, s]));
}

async function saveState(c, key, patch) {
  const keys = Object.keys(patch);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).concat('updated_at = now()').join(', ');
  await c.query(`UPDATE valley.sync_state SET ${sets} WHERE model = $1`, [key, ...keys.map((k) => patch[k])]);
}

// Which of the spec's fields this Fulfil instance has. Checked again when models.js asks for a field that has never
// been checked (a new code version), and after every nightly run (runNightly clears fields_checked), so a field
// skipped once is tried again. Only a 400/404 that names the field marks it missing (fulfil.js invalidFields); any
// other error leaves the last list in place. When a field starts working (or is new in models.js) the model is
// backfilled again so existing rows get it.
export const fieldsChanged = (spec, state) => {
  const known = new Set([...(state.fields_synced || []), ...(state.invalid_fields || [])]);
  return !state.fields_synced || fieldsOf(spec).some((f) => !known.has(f));
};

// Fulfil won't serve the model at all: not exposed by the API (404) or the API user may not search it ("not allowed",
// 403). Field-level 400/404s are handled before this is asked (they name a field).
export const modelRefused = (e) => e instanceof FulfilError && e.status !== 0 && e.status !== 401 && e.status !== 429 && e.status < 500
  && (e.status === 404 || e.status === 403 || /not allowed|access denied|permission|not found/i.test(e.message));

export const UNAVAILABLE_NOTE = 'Not available from Fulfil (checked once a day)';

async function markUnavailable(spec, state, e) {
  const patch = { phase: 'unavailable', last_error: `${UNAVAILABLE_NOTE}: ${safeError(e)}`, last_run_at: new Date() };
  await saveState({ query }, spec.key, patch);
  Object.assign(state, patch);
}

async function checkFields(fulfil, spec, state) {
  if (state.fields_checked && !fieldsChanged(spec, state)) return true;
  let bad;
  try {
    bad = await fulfil.invalidFields(spec.model, fieldsOf(spec).concat(['create_date', 'write_date']), spec.ref ? INACTIVE : undefined);
  } catch (e) {
    const fulfilSaid = e instanceof FulfilError && e.status !== 0 && e.status !== 401 && e.status !== 429;
    if (spec.optional && modelRefused(e)) {
      await markUnavailable(spec, state, e);
      return false;
    }
    if (fulfilSaid && state.last_success_at) {
      // A model that synced before: a failed re-check drops nothing. Keep the last list of missing fields (fields_checked
      // stays false, so it is tried again next run); fields new in models.js are still requested and backfilled.
      state.recheck_error = `Couldn't re-check which fields Fulfil has (${safeError(e)}); kept the previous list.`;
      await applyFields(spec, state, state.invalid_fields || [], { fields_checked: false });
      return true;
    }
    if (fulfilSaid && spec.optional) {
      await markUnavailable(spec, state, e);
      return false;
    }
    throw e;
  }
  await applyFields(spec, state, bad, { fields_checked: true, last_error: null });
  return true;
}

async function applyFields(spec, state, bad, extra) {
  const active = fieldsOf(spec).filter((f) => !bad.includes(f));
  const before = state.fields_synced;
  // Unknown history (rows synced before fields were tracked) counts every field as new, once.
  const added = before ? active.filter((f) => !before.includes(f)) : active;
  const patch = { ...extra, invalid_fields: bad, fields_synced: active };
  if (added.length && state.phase === 'incremental') {
    Object.assign(patch, { phase: 'backfill', backfill_started_at: null, backfill_last_id: 0, domain_variant: 0, rows_total: 0 });
  }
  await saveState({ query }, spec.key, patch);
  Object.assign(state, patch);
}

const requestFields = (spec, state) => {
  const skip = new Set(state.invalid_fields || []);
  return { skip, fields: ['create_date', 'write_date', ...fieldsOf(spec)].filter((f) => !skip.has(f)) };
};

// One search_read with the model's current field list. If Fulfil refuses it with a 400/404 that names one of the
// requested fields (e.g. "Fulfil said 400: company"), that field is added to the skipped list and the page is asked
// for again straight away, so one missing field never stops the model's sync.
async function fetchPage(fulfil, spec, state, args, stats) {
  for (;;) {
    const { skip, fields } = requestFields(spec, state);
    try {
      return { recs: await fulfil.searchRead(spec.model, { ...args, fields }), skip };
    } catch (e) {
      const named = e instanceof FulfilError && (e.status === 400 || e.status === 404)
        ? fieldsOf(spec).filter((f) => !skip.has(f) && namesField(e.message, f)) : [];
      if (!named.length) throw e;
      const bad = [...(state.invalid_fields || []), ...named];
      const patch = { invalid_fields: bad, fields_synced: fieldsOf(spec).filter((f) => !bad.includes(f)) };
      await saveState({ query }, spec.key, patch);
      Object.assign(state, patch);
      if (stats) stats.skipped_fields = [...(stats.skipped_fields || []), ...named];
    }
  }
}

// ---------------------------------------------------------------- one model
async function backfillModel(fulfil, spec, state, deadline, stats) {
  const domains = backfillDomains(spec, state.backfill_from || backfillFrom());
  if (!state.backfill_started_at) {
    state.backfill_started_at = new Date();
    await saveState({ query }, spec.key, { backfill_started_at: state.backfill_started_at });
  }
  while (Date.now() < deadline) {
    const base = domains[Math.min(state.domain_variant, domains.length - 1)];
    let recs;
    let skip;
    try {
      ({ recs, skip } = await fetchPage(fulfil, spec, state, {
        domain: [...base, ['id', '>', Number(state.backfill_last_id)]], limit: PAGE, order: [['id', 'ASC']], context: spec.ref ? INACTIVE : undefined,
      }, stats));
    } catch (e) {
      // The instance may not accept this form of the date filter; try the next form before giving up.
      if (e instanceof FulfilError && e.status >= 400 && e.status < 600 && e.status !== 401 && e.status !== 429 && state.domain_variant < domains.length - 1) {
        state.domain_variant++;
        await saveState({ query }, spec.key, { domain_variant: state.domain_variant });
        continue;
      }
      throw e;
    }
    const rows = recs.map((r) => rowOf(spec, r, skip));
    const lastId = rows.length ? Math.max(...rows.map((r) => r.id)) : Number(state.backfill_last_id);
    const done = recs.length < PAGE;
    await tx(async (c) => {
      await upsert(c, spec, rows);
      const patch = { backfill_last_id: lastId, rows_total: Number(state.rows_total) + rows.length, last_run_at: new Date(), last_error: null };
      if (done) Object.assign(patch, { phase: 'incremental', cursor: new Date(new Date(state.backfill_started_at).getTime() - OVERLAP_MS), last_success_at: new Date() });
      await saveState(c, spec.key, patch);
    });
    state.backfill_last_id = lastId;
    state.rows_total = Number(state.rows_total) + rows.length;
    stats.fetched += rows.length;
    if (done) {
      state.phase = 'incremental';
      return true;
    }
  }
  return false;
}

async function incrementalModel(fulfil, spec, state, deadline, stats) {
  let threshold = state.pass_threshold ? new Date(state.pass_threshold) : new Date(new Date(state.cursor || state.backfill_started_at || 0).getTime() - OVERLAP_MS);
  let lastId = Number(state.pass_last_id || 0);
  let maxTs = state.pass_max_ts ? new Date(state.pass_max_ts) : null;
  if (!state.pass_threshold) await saveState({ query }, spec.key, { pass_threshold: threshold, pass_last_id: 0, pass_max_ts: null });
  while (Date.now() < deadline) {
    const changed = ['OR', ['write_date', '>=', { __datetime: threshold }], ['create_date', '>=', { __datetime: threshold }]];
    const { recs, skip } = await fetchPage(fulfil, spec, state, {
      domain: [changed, ['id', '>', lastId]], limit: PAGE, order: [['id', 'ASC']], context: spec.ref ? INACTIVE : undefined,
    }, stats);
    const rows = recs.map((r) => rowOf(spec, r, skip));
    for (const r of rows) {
      const t = new Date(r.write_date || r.create_date || 0);
      if (!maxTs || t > maxTs) maxTs = t;
    }
    if (rows.length) lastId = Math.max(...rows.map((r) => r.id));
    const done = recs.length < PAGE;
    await tx(async (c) => {
      await upsert(c, spec, rows);
      const patch = { last_run_at: new Date(), last_error: null };
      if (done) {
        const prev = state.cursor ? new Date(state.cursor) : null;
        Object.assign(patch, { cursor: maxTs && (!prev || maxTs > prev) ? maxTs : prev, pass_threshold: null, pass_last_id: 0, pass_max_ts: null, last_success_at: new Date() });
      } else {
        Object.assign(patch, { pass_last_id: lastId, pass_max_ts: maxTs });
      }
      await saveState(c, spec.key, patch);
    });
    stats.fetched += rows.length;
    if (done) return true;
  }
  return false;
}

// ---------------------------------------------------------------- jobs
async function withRun(job, deadlineMs, fn) {
  await migrate();
  const holder = crypto.randomBytes(8).toString('hex');
  if (!(await acquireLease('fulfil', holder, Math.ceil((deadlineMs - Date.now()) / 1000) + 120))) {
    return { ok: true, skipped: 'Another sync is still running.' };
  }
  const run = (await query('INSERT INTO valley.sync_run (job) VALUES ($1) RETURNING id', [job])).rows[0].id;
  const stats = {};
  let error = null;
  try {
    await fn(stats);
  } catch (e) {
    error = safeError(e);
  } finally {
    const failed = Object.values(stats).some((s) => s && s.error);
    await query('UPDATE valley.sync_run SET finished_at = now(), ok = $2, stats = $3, error = $4 WHERE id = $1', [run, !error && !failed, stats, error]).catch(() => {});
    await releaseLease('fulfil', holder).catch(() => {});
  }
  const failed = Object.entries(stats).filter(([, s]) => s && s.error).map(([k]) => k);
  return { ok: !error && !failed.length, run, error, failed };
}

export async function runSync({ deadline = Date.now() + 240e3, fulfil = new FulfilClient(), job = 'sync' } = {}) {
  return withRun(job, deadline, async (stats) => {
    const states = await ensureStates();
    const one = async (spec, fn) => {
      const st = states.get(spec.key);
      const s = (stats[spec.key] = stats[spec.key] || { fetched: 0 });
      try {
        if (!(await checkFields(fulfil, spec, st))) { s.unavailable = true; return; }
        if (st.recheck_error) { s.note = st.recheck_error; delete st.recheck_error; }
        if (fn === incrementalModel && st.phase !== 'incremental') { s.refetch = 'new fields: backfilling again'; return; } // picked up by the backfill pass below
        s.done = await fn(fulfil, spec, st, deadline, s);
      } catch (e) {
        if (spec.optional && modelRefused(e)) {
          await markUnavailable(spec, st, e).catch(() => {});
          s.unavailable = true;
          return;
        }
        s.error = safeError(e);
        await saveState({ query }, spec.key, { last_error: s.error, last_run_at: new Date() }).catch(() => {});
      }
    };
    // Changes first (cheap, keeps finished models fresh), then backfill with the time left.
    for (const spec of MODELS) {
      if (Date.now() >= deadline) break;
      if (states.get(spec.key).phase === 'incremental') await one(spec, incrementalModel);
    }
    for (const spec of MODELS) {
      if (Date.now() >= deadline) break;
      if (states.get(spec.key).phase === 'backfill') await one(spec, backfillModel);
    }
    // New rows get their company (Fulfil's field, or derived from accounts, journal entries and invoices).
    try { await refreshCompanies(); } catch (e) { stats.companies = { error: safeError(e) }; }
  });
}

// Models Fulfil refused (not exposed, or not allowed): asked once a day whether they can be read now. One that answers
// goes back to a normal backfill; one that still refuses stays unavailable and is not a sync failure.
async function recheckUnavailable(fulfil) {
  const states = await ensureStates();
  let back = 0;
  for (const spec of MODELS) {
    const st = states.get(spec.key);
    if (st.phase !== 'unavailable') continue;
    try {
      await fulfil.searchRead(spec.model, { fields: ['id'], limit: 1, context: spec.ref ? INACTIVE : undefined });
      await saveState({ query }, spec.key, { phase: 'backfill', backfill_started_at: null, backfill_last_id: 0, domain_variant: 0, rows_total: 0, fields_checked: false, last_error: null });
      back++;
    } catch (e) {
      if (!(e instanceof FulfilError) || [0, 401, 429].includes(e.status) || e.status >= 500) throw e;
      await markUnavailable(spec, st, e);
    }
  }
  return back;
}

// Today's account balances as Fulfil computes them (Fulfil ignores a date context, so none is sent).
async function accountBalances(fulfil, asOf) {
  let lastId = 0;
  let n = 0;
  for (;;) {
    const recs = await fulfil.searchRead('account.account', {
      domain: [['id', '>', lastId]], fields: ['debit', 'credit', 'balance'], limit: PAGE,
      context: INACTIVE,
    });
    if (recs.length) {
      const params = [];
      const vals = recs.map((r) => {
        params.push(Number(r.id), asOf, convert('num', r.debit), convert('num', r.credit), convert('num', r.balance));
        const i = params.length;
        return `($${i - 4},$${i - 3},$${i - 2},$${i - 1},$${i})`;
      });
      await query(`INSERT INTO valley.account_balance (account_id, as_of, debit, credit, balance) VALUES ${vals.join(',')}
        ON CONFLICT (account_id, as_of) DO UPDATE SET debit = EXCLUDED.debit, credit = EXCLUDED.credit, balance = EXCLUDED.balance, synced_at = now()`, params);
      lastId = Math.max(...recs.map((r) => Number(r.id)));
      n += recs.length;
    }
    if (recs.length < PAGE) return n;
  }
}

// On-hand quantity per warehouse (including its sub-locations), valued at the product's cost price.
async function inventorySnapshot(fulfil, asOf, deadline) {
  const whs = (await query("SELECT id FROM valley.location WHERE type = 'warehouse' AND coalesce(active, true)")).rows.map((r) => r.id);
  let n = 0;
  for (const wh of whs) {
    if (Date.now() >= deadline) throw new Error('Out of time before every warehouse was counted');
    const rows = [];
    let lastId = 0;
    let fields = ['quantity', 'cost_price'];
    for (;;) {
      let recs;
      try {
        recs = await fulfil.searchRead('product.product', {
          domain: [['type', '=', 'goods'], ['id', '>', lastId]], fields, limit: PAGE,
          context: { locations: [wh], stock_date_end: { __date: asOf }, with_childs: true },
        });
      } catch (e) {
        if (fields[0] === 'quantity' && e instanceof FulfilError && e.status !== 429 && e.status !== 0) { fields = ['quantity_on_hand', 'cost_price']; continue; }
        throw e;
      }
      for (const r of recs) {
        const q = Number(r.quantity ?? r.quantity_on_hand ?? 0);
        if (!q) continue;
        const cost = r.cost_price != null ? Number(r.cost_price) : null;
        rows.push([asOf, wh, Number(r.id), String(q), cost == null ? null : String(cost), cost == null ? null : (q * cost).toFixed(4)]);
      }
      if (recs.length) lastId = Math.max(...recs.map((r) => Number(r.id)));
      if (recs.length < PAGE) break;
    }
    await tx(async (c) => {
      await c.query('DELETE FROM valley.inventory_snapshot WHERE as_of = $1 AND location_id = $2', [asOf, wh]);
      for (let i = 0; i < rows.length; i += 1000) {
        const chunk = rows.slice(i, i + 1000);
        const params = chunk.flat();
        const vals = chunk.map((_, j) => `($${j * 6 + 1},$${j * 6 + 2},$${j * 6 + 3},$${j * 6 + 4},$${j * 6 + 5},$${j * 6 + 6})`);
        await c.query(`INSERT INTO valley.inventory_snapshot (as_of, location_id, product_id, quantity, unit_cost, value) VALUES ${vals.join(',')}`, params);
      }
    });
    n += rows.length;
  }
  return n;
}

// AR/AP aging from open invoices, by due date (invoice date when there is none).
export async function agingSnapshot(asOf) {
  await tx(async (c) => {
    await c.query('DELETE FROM valley.aging_snapshot WHERE as_of = $1', [asOf]);
    await c.query(`
      INSERT INTO valley.aging_snapshot (as_of, side, party_id, current, d1_30, d31_60, d61_90, d90_plus, total)
      SELECT $1::date, side, party_id,
        sum(CASE WHEN age <= 0 THEN amt ELSE 0 END),
        sum(CASE WHEN age BETWEEN 1 AND 30 THEN amt ELSE 0 END),
        sum(CASE WHEN age BETWEEN 31 AND 60 THEN amt ELSE 0 END),
        sum(CASE WHEN age BETWEEN 61 AND 90 THEN amt ELSE 0 END),
        sum(CASE WHEN age > 90 THEN amt ELSE 0 END),
        sum(amt)
      FROM (
        SELECT side, party_id, net_to_pay AS amt, $1::date - coalesce(due_date, invoice_date, $1::date) AS age
        FROM valley.v_invoice
        WHERE state NOT IN ('draft', 'paid', 'cancel', 'cancelled') AND net_to_pay <> 0 AND party_id IS NOT NULL
          AND coalesce(invoice_date, $1::date) <= $1::date
      ) x
      GROUP BY side, party_id`, [asOf]);
  });
}

// Open invoices whose state may be stale (paid long ago, but not edited since they were first synced): read again by id
// so their state and open amount are current. Invoices Fulfil no longer returns are left as they are.
export async function refreshOpenInvoices(fulfil, deadline = Date.now() + 120e3) {
  const spec = MODELS.find((m) => m.key === 'invoice');
  const state = (await ensureStates()).get('invoice');
  if (state.phase === 'unavailable') return 0;
  const ids = (await query("SELECT id FROM valley.invoice WHERE state IS NULL OR state NOT IN ('draft', 'paid', 'cancel', 'cancelled') ORDER BY id")).rows.map((r) => Number(r.id));
  let n = 0;
  for (let i = 0; i < ids.length; i += 200) {
    if (Date.now() >= deadline) throw new Error(`Out of time after ${n} of ${ids.length} open invoices`);
    const batch = ids.slice(i, i + 200);
    const { recs, skip } = await fetchPage(fulfil, spec, state, { domain: [['id', 'in', batch]], limit: batch.length, order: [['id', 'ASC']] });
    await tx((c) => upsert(c, spec, recs.map((r) => rowOf(spec, r, skip))));
    n += recs.length;
  }
  return n;
}

export async function runNightly({ deadline = Date.now() + 240e3, fulfil = new FulfilClient(), asOf = todayET() } = {}) {
  return withRun('nightly', deadline, async (stats) => {
    const step = async (name, fn) => {
      try { stats[name] = { rows: await fn() }; } catch (e) { stats[name] = { error: safeError(e) }; }
    };
    // Every model's fields are re-checked on the next sync, so a field skipped after an error is tried again.
    await query("UPDATE valley.sync_state SET fields_checked = false WHERE phase <> 'unavailable'");
    await step('unavailable_models', () => recheckUnavailable(fulfil));
    // Fulfil ignores the date/fiscal-year context on balance reads, so only today's balances are read; earlier dates
    // are worked out from them and the synced journal items (ledger.js balancesOn).
    await step('balances', () => accountBalances(fulfil, asOf));
    await step('inventory', () => inventorySnapshot(fulfil, asOf, deadline));
    await step('open_invoices', () => refreshOpenInvoices(fulfil, deadline));
    await step('companies', async () => Object.values((await refreshCompanies()).unresolved || {}).reduce((t, x) => t + x, 0));
    await step('aging', async () => { await valleyCompany(); await agingSnapshot(asOf); return (await query('SELECT count(*)::int AS n FROM valley.aging_snapshot WHERE as_of = $1', [asOf])).rows[0].n; });
  });
}

// Rows deleted in Fulfil (drafts removed, lines edited away) in the last 45 days.
export async function runWeekly({ deadline = Date.now() + 240e3, fulfil = new FulfilClient(), days = RECONCILE_DAYS } = {}) {
  return withRun('weekly', deadline, async (stats) => {
    const states = await ensureStates();
    const since = addDays(todayET(), -days);
    for (const spec of MODELS) {
      if (!spec.reconcile || Date.now() >= deadline) continue;
      if (states.get(spec.key).phase !== 'incremental') continue;
      try {
        const remote = new Set();
        let lastId = 0;
        for (;;) {
          const recs = await fulfil.searchRead(spec.model, { domain: [[spec.reconcile.field, '>=', { __date: since }], ['id', '>', lastId]], fields: ['id'], limit: 1000 });
          for (const r of recs) remote.add(Number(r.id));
          if (recs.length) lastId = Math.max(...recs.map((r) => Number(r.id)));
          if (recs.length < 1000) break;
          if (Date.now() >= deadline) throw new Error('Out of time');
        }
        const where = spec.reconcile.localWhere || `${spec.reconcile.column} >= $1`;
        const local = (await query(`SELECT id FROM valley.${spec.table} WHERE ${where}`, [since])).rows.map((r) => r.id);
        const gone = local.filter((id) => !remote.has(id));
        if (gone.length) {
          await tx(async (c) => {
            for (const ch of spec.children || []) await c.query(`DELETE FROM valley.${ch.table} WHERE ${ch.fk} = ANY($1)`, [gone]);
            await c.query(`DELETE FROM valley.${spec.table} WHERE id = ANY($1)`, [gone]);
          });
        }
        stats[spec.key] = { checked: local.length, deleted: gone.length };
      } catch (e) {
        stats[spec.key] = { error: safeError(e) };
      }
    }
  });
}

// Admin → "Re-sync history now": every model is fetched again from the start of the history (and its fields are
// re-checked), so columns added since the rows were first synced fill in. Rows stay in place while it runs.
export async function requestHistoryReload() {
  await migrate();
  const r = await query(`UPDATE valley.sync_state SET phase = 'backfill', backfill_started_at = NULL, backfill_last_id = 0, domain_variant = 0,
      rows_total = 0, fields_checked = false, updated_at = now() WHERE phase <> 'unavailable'`);
  return { models: r.rowCount };
}

// For the Admin page and the data-status tool: progress only, never figures.
export async function syncStatus() {
  await migrate();
  const s = await query(`SELECT model, phase, backfill_from, rows_total, cursor, last_run_at, last_success_at, last_error, invalid_fields
    FROM valley.sync_state ORDER BY model`);
  const runs = await query('SELECT id, job, started_at, finished_at, ok, error FROM valley.sync_run ORDER BY started_at DESC LIMIT 15');
  return { models: s.rows, runs: runs.rows };
}
