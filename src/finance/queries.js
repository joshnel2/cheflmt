// Read-only questions over Valley's synced Fulfil data. Every function here is reached only through a tool or route
// that has already checked the caller is signed in with the Valley data permission (see access.js).
// Figures are summarized; customer names are decrypted only for the rows being returned.
import { HttpError } from '../http.js';
import { query, migrate, financeConfigured } from './db.js';
import { open } from './secure.js';
import { backfillFrom, todayET } from './sync.js';
import { accountCategories, mappingStatus } from './ledger.js';
import { valleyCompany, companyMeta } from './company.js';

export const BOOKED_SALE = ['confirmed', 'processing', 'done'];
export const OPEN_SALE = ['confirmed', 'processing'];
export const POSTED_INVOICE = ['posted', 'paid'];
export const CLOSED_INVOICE = ['draft', 'paid', 'cancel', 'cancelled'];
export const OPEN_PO = ['confirmed', 'processing'];

export const money = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100);
export const qty = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 1000) / 1000);
export const lim = (n, d = 15, max = 100) => Math.max(1, Math.min(max, parseInt(n, 10) || d));
const ymd = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
const monthStart = (d) => `${d.slice(0, 7)}-01`;
const monthsBack = (d, n) => { const t = new Date(Date.parse(`${monthStart(d)}T00:00:00Z`)); t.setUTCMonth(t.getUTCMonth() - n); return t.toISOString().slice(0, 10); };
const monthEnd = (d) => { const t = new Date(Date.parse(`${monthStart(d)}T00:00:00Z`)); t.setUTCMonth(t.getUTCMonth() + 1); return addDays(t.toISOString().slice(0, 10), -1); };

export async function ready() {
  if (!financeConfigured()) throw new HttpError(503, 'Valley data is not connected yet.');
  await migrate();
  await valleyCompany(); // keeps valley.scope (the company the views filter on) current
}

// Defaults: the last five months through today, never before the start of the synced history.
export function range(args = {}) {
  const today = todayET();
  const from = args.from || [monthsBack(today, 4), backfillFrom()].sort().at(-1);
  const to = args.to || today;
  if (!ymd.test(from) || !ymd.test(to)) throw new HttpError(400, 'Dates must be YYYY-MM-DD.');
  if (from > to) throw new HttpError(400, '"from" must be on or before "to".');
  return { from, to };
}

export async function meta() {
  const r = await query(`SELECT max(last_success_at) AS synced_at, bool_and(phase <> 'backfill') AS backfill_done
    FROM valley.sync_state WHERE model IN ('sale','sale_line','invoice','invoice_line','purchase','party','product')`);
  const row = r.rows[0] || {};
  const co = companyMeta(await valleyCompany());
  const notes = [co.company_note, row.backfill_done ? null : 'A sync from Fulfil is still loading history, so these figures may be incomplete.'].filter(Boolean);
  return {
    ...co,
    source: 'Fulfil (system of record for Valley)',
    data_synced_at: row.synced_at || null,
    history_from: backfillFrom(),
    account_mapping: await mappingStatus(),
    ...(notes.length ? { note: notes.join(' ') } : {}),
  };
}

export async function partyNames(ids) {
  const list = [...new Set(ids.filter((x) => x !== null && x !== undefined).map(Number))];
  if (!list.length) return new Map();
  const r = await query('SELECT id, name_enc FROM valley.party WHERE id = ANY($1)', [list]);
  const m = new Map();
  for (const row of r.rows) {
    try { m.set(row.id, open(row.name_enc)); } catch { m.set(row.id, null); }
  }
  return m;
}

export const nameOf = (names, id) => (id === null || id === undefined ? null : names.get(Number(id)) || `Party #${id}`);

// ---------------------------------------------------------------- data status
export async function dataStatus() {
  await ready();
  const r = await query('SELECT model, phase, last_success_at, last_error, rows_total FROM valley.sync_state ORDER BY model');
  const runs = await query("SELECT job, max(finished_at) FILTER (WHERE ok) AS last_ok FROM valley.sync_run GROUP BY job");
  return {
    ...(await meta()),
    jobs: Object.fromEntries(runs.rows.map((x) => [x.job, x.last_ok])),
    models: r.rows.map((x) => ({
      model: x.model, phase: x.phase, last_success_at: x.last_success_at, rows: Number(x.rows_total),
      has_error: !!x.last_error && x.phase !== 'unavailable',
      ...(x.phase === 'unavailable' ? { available: false, note: 'Not available from Fulfil (checked once a day); not a sync failure.' } : {}),
    })),
  };
}

// Stock comes from Fulfil's on-hand quantities, which this instance gives company-wide: every warehouse answers with
// the same products and value, whichever company owns it. Until a Valley-only figure can be worked out (it would need
// opening quantities per warehouse, which the synced stock moves don't have), stock figures are labelled as such.
export const STOCK_SCOPE = 'All companies in Fulfil (not Valley-only)';
export const STOCK_SCOPE_NOTE = 'Fulfil returns the same stock for every warehouse, so this is the stock of every company in Fulfil, not just Valley\'s warehouses (VFS HQ, Malvern, Savory, Lambs Lab, Amazon FBA).';

// ---------------------------------------------------------------- overview
async function monthFigures(from, to) {
  const [inv, so, po] = await Promise.all([
    query(`SELECT coalesce(sum(net_untaxed),0) AS v, count(*)::int AS n FROM valley.v_invoice WHERE side='out' AND state = ANY($3) AND invoice_date BETWEEN $1 AND $2`, [from, to, POSTED_INVOICE]),
    query(`SELECT coalesce(sum(untaxed_amount),0) AS v, count(*)::int AS n FROM valley.v_sale WHERE state = ANY($3) AND sale_date BETWEEN $1 AND $2`, [from, to, BOOKED_SALE]),
    query(`SELECT coalesce(sum(untaxed_amount),0) AS v, count(*)::int AS n FROM valley.v_purchase WHERE state = ANY($3) AND purchase_date BETWEEN $1 AND $2`, [from, to, [...OPEN_PO, 'done']]),
  ]);
  return {
    from, to,
    invoiced_revenue: money(inv.rows[0].v), invoices: inv.rows[0].n,
    orders_booked: money(so.rows[0].v), orders: so.rows[0].n,
    purchases_ordered: money(po.rows[0].v), purchase_orders: po.rows[0].n,
  };
}

// The period to compare [from, to] with. A period that starts on the 1st is compared with the same days N months
// earlier (Dec 1-4 with Nov 1-4; Oct 1-Dec 4 with Jul 1-Sep 4); any other period with the equal-length period just
// before it. "complete" is false when that period starts before the synced history (then there is nothing to compare).
export function priorPeriod(from, to) {
  let out;
  if (from === monthStart(from)) {
    const n = (Number(to.slice(0, 4)) * 12 + Number(to.slice(5, 7))) - (Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7))) + 1;
    const pFrom = monthsBack(from, n);
    const shifted = `${monthsBack(to, n).slice(0, 8)}${to.slice(8)}`;
    const endOfMonth = monthEnd(monthsBack(to, n));
    out = { from: pFrom, to: to === monthEnd(to) || shifted > endOfMonth ? endOfMonth : shifted };
  } else {
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400e3) + 1;
    out = { from: addDays(from, -days), to: addDays(from, -1) };
  }
  return { ...out, complete: out.from >= backfillFrom() };
}

// Headline figures. With from/to: that period against the one just before it. With month (YYYY-MM) or nothing: the
// month (to date) against the whole prior month. Receivables, payables, inventory and open orders are as of today.
const qualityTile = (q) => ({
  ...(q.estimate.invoices ? { estimated: true, estimated_amount: q.estimate.amount } : {}),
  ...(q.unverified_older.invoices ? { unverified_older: q.unverified_older.amount, unverified_older_invoices: q.unverified_older.invoices } : {}),
});

export async function overview({ month, from, to } = {}) {
  await ready();
  const today = todayET();
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'month must be YYYY-MM.');
  let start;
  let end;
  let prev;
  if (!month && (from || to)) {
    ({ from: start, to: end } = range({ from, to }));
    prev = priorPeriod(start, end);
  } else {
    start = month ? `${month}-01` : monthStart(today);
    end = [monthEnd(start), today].sort()[0];
    prev = { from: monthsBack(start, 1), to: addDays(start, -1), complete: monthsBack(start, 1) >= backfillFrom() };
  }
  const [arq, apq] = await Promise.all([openQuality('out'), openQuality('in')]);
  const [cur, before, ar, ap, inv, open, sni] = await Promise.all([
    monthFigures(start, end),
    monthFigures(prev.from, prev.to),
    query(`SELECT coalesce(sum(net_to_pay),0) AS total,
        coalesce(sum(net_to_pay) FILTER (WHERE $1::date - coalesce(due_date, invoice_date) > 60),0) AS over60
      FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($2)) AND net_to_pay <> 0`, [today, CLOSED_INVOICE]),
    query(`SELECT coalesce(sum(net_to_pay),0) AS total,
        coalesce(sum(net_to_pay) FILTER (WHERE coalesce(due_date, invoice_date) <= $1::date + 7),0) AS due7
      FROM valley.v_invoice WHERE side='in' AND NOT (state = ANY($2)) AND net_to_pay <> 0`, [today, CLOSED_INVOICE]),
    query(`SELECT as_of, coalesce(sum(value),0) AS v FROM valley.v_inventory_company WHERE as_of = (SELECT max(as_of) FROM valley.inventory_snapshot) GROUP BY as_of`),
    query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_sale WHERE state = ANY($1)`, [OPEN_SALE]),
    query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_sale WHERE state = ANY($1) AND shipment_state = 'sent' AND invoice_state = 'none'`, [BOOKED_SALE]),
  ]);
  return {
    ...(await meta()),
    month: start.slice(0, 7),
    period: { from: start, to: end },
    this_period: cur,
    prior_period: { ...before, complete: prev.complete },
    prior_month: before, // older name, kept for callers that read it
    receivables: { as_of: today, open_total: money(ar.rows[0].total), over_60_days_past_due: money(ar.rows[0].over60), ...qualityTile(arq) },
    payables: { as_of: today, open_total: money(ap.rows[0].total), due_within_7_days_or_overdue: money(ap.rows[0].due7), ...qualityTile(apq) },
    inventory: inv.rows[0] ? { value: money(inv.rows[0].v), as_of: inv.rows[0].as_of, scope: STOCK_SCOPE, basis: `${STOCK_SCOPE}: ${STOCK_SCOPE_NOTE}` } : { value: null, note: 'No inventory snapshot yet (taken nightly).' },
    open_orders: { as_of: today, count: open.rows[0].n, untaxed: money(open.rows[0].v) },
    shipped_not_invoiced: { as_of: today, count: sni.rows[0].n, untaxed: money(sni.rows[0].v) },
    amounts: 'USD, before tax',
  };
}

// ---------------------------------------------------------------- sales
const GROUPS = {
  month: (d) => `to_char(date_trunc('month', ${d}), 'YYYY-MM')`,
  week: (d) => `to_char(date_trunc('week', ${d}), 'YYYY-MM-DD')`,
};

export async function sales({ from, to, group_by = 'month', customer_id, product_id, limit } = {}) {
  await ready();
  const r = range({ from, to });
  if (!['month', 'week', 'customer', 'product', 'channel'].includes(group_by)) throw new HttpError(400, 'group_by must be month, week, customer, product or channel.');
  const n = lim(limit, 25, 200);
  const time = group_by === 'month' || group_by === 'week';
  const soKey = time ? GROUPS[group_by]('s.sale_date') : { customer: 's.party_id', product: 'l.product_id', channel: 's.channel_id' }[group_by];
  const ivKey = time ? GROUPS[group_by]('l.invoice_date') : { customer: 'l.party_id', product: 'l.product_id', channel: 'NULL' }[group_by];
  const p = [r.from, r.to];
  let soWhere = `s.state = ANY($3) AND s.sale_date BETWEEN $1 AND $2 AND coalesce(l.type,'line') = 'line'`;
  let ivWhere = `l.side='out' AND l.invoice_state = ANY($3) AND l.invoice_date BETWEEN $1 AND $2 AND coalesce(l.type,'line') = 'line'`;
  const extra = [];
  if (customer_id) { extra.push(Number(customer_id)); soWhere += ` AND s.party_id = $${3 + extra.length}`; ivWhere += ` AND l.party_id = $${3 + extra.length}`; }
  if (product_id) { extra.push(Number(product_id)); soWhere += ` AND l.product_id = $${3 + extra.length}`; ivWhere += ` AND l.product_id = $${3 + extra.length}`; }
  const [so, iv] = await Promise.all([
    query(`SELECT ${soKey} AS k, sum(l.amount) AS amt, sum(l.quantity) AS q, count(DISTINCT s.id)::int AS n
      FROM valley.sale_line l JOIN valley.v_sale s ON s.id = l.sale_id WHERE ${soWhere} GROUP BY 1`, [...p, BOOKED_SALE, ...extra]),
    group_by === 'channel' ? { rows: [] } : query(`SELECT ${ivKey} AS k, sum(l.net_amount) AS amt, sum(l.net_quantity) AS q, count(DISTINCT l.invoice_id)::int AS n
      FROM valley.v_invoice_line l WHERE ${ivWhere} GROUP BY 1`, [...p, POSTED_INVOICE, ...extra]),
  ]);
  const rows = new Map();
  const get = (k) => { const key = k === null ? 'none' : String(k); if (!rows.has(key)) rows.set(key, { key: k, orders_booked: 0, order_count: 0, ordered_qty: 0, invoiced_revenue: 0, invoice_count: 0, invoiced_qty: 0 }); return rows.get(key); };
  for (const x of so.rows) Object.assign(get(x.k), { orders_booked: money(x.amt), order_count: x.n, ordered_qty: qty(x.q) });
  for (const x of iv.rows) Object.assign(get(x.k), { invoiced_revenue: money(x.amt), invoice_count: x.n, invoiced_qty: qty(x.q) });
  let list = [...rows.values()];
  if (time) list.sort((a, b) => String(a.key).localeCompare(String(b.key)));
  else list.sort((a, b) => (b.invoiced_revenue || b.orders_booked) - (a.invoiced_revenue || a.orders_booked));
  const total = list.reduce((t, x) => ({ orders_booked: t.orders_booked + x.orders_booked, invoiced_revenue: t.invoiced_revenue + x.invoiced_revenue }), { orders_booked: 0, invoiced_revenue: 0 });
  list = list.slice(0, n);
  if (group_by === 'customer') {
    const names = await partyNames(list.map((x) => x.key));
    list = list.map((x) => ({ customer_id: x.key, customer: nameOf(names, x.key), ...x, key: undefined }));
  } else if (group_by === 'product') {
    const pr = await query('SELECT id, code, name FROM valley.product WHERE id = ANY($1)', [list.map((x) => Number(x.key)).filter(Boolean)]);
    const pm = new Map(pr.rows.map((x) => [x.id, x]));
    list = list.map((x) => ({ product_id: x.key, sku: pm.get(Number(x.key))?.code || null, product: pm.get(Number(x.key))?.name || null, ...x, key: undefined }));
  } else if (group_by === 'channel') {
    const ch = await query('SELECT id, name FROM valley.sale_channel WHERE id = ANY($1)', [list.map((x) => Number(x.key)).filter(Boolean)]);
    const cm = new Map(ch.rows.map((x) => [x.id, x.name]));
    list = list.map((x) => ({ channel_id: x.key, channel: cm.get(Number(x.key)) || (x.key ? `Channel #${x.key}` : 'No channel'), ...x, key: undefined }));
  } else {
    list = list.map((x) => ({ [group_by]: x.key, ...x, key: undefined }));
  }
  return {
    ...(await meta()), from: r.from, to: r.to, group_by,
    totals: { orders_booked: money(total.orders_booked), invoiced_revenue: money(total.invoiced_revenue) },
    rows: list.map((x) => JSON.parse(JSON.stringify(x))),
    definitions: 'orders_booked = confirmed/processing/done sales order lines by order date; invoiced_revenue = posted/paid customer invoice lines by invoice date, credit notes subtracted. Before tax.',
  };
}

export async function openOrders({ limit } = {}) {
  await ready();
  const n = lim(limit, 15);
  const today = todayET();
  const [sum, by, top] = await Promise.all([
    query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v, min(sale_date) AS oldest FROM valley.v_sale WHERE state = ANY($1)`, [OPEN_SALE]),
    query(`SELECT coalesce(shipment_state,'unknown') AS s, count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_sale WHERE state = ANY($1) GROUP BY 1 ORDER BY 3 DESC`, [OPEN_SALE]),
    query(`SELECT id, number, party_id, sale_date, untaxed_amount, shipment_state, invoice_state FROM valley.v_sale WHERE state = ANY($1) ORDER BY untaxed_amount DESC NULLS LAST LIMIT $2`, [OPEN_SALE, n]),
  ]);
  const names = await partyNames(top.rows.map((x) => x.party_id));
  return {
    ...(await meta()),
    open_orders: sum.rows[0].n, untaxed_total: money(sum.rows[0].v), oldest_order_date: sum.rows[0].oldest,
    by_shipment_state: by.rows.map((x) => ({ shipment_state: x.s, count: x.n, untaxed: money(x.v) })),
    largest: top.rows.map((x) => ({
      sale_id: x.id, number: x.number, customer_id: x.party_id, customer: nameOf(names, x.party_id), sale_date: x.sale_date,
      days_open: x.sale_date ? Math.round((Date.parse(today) - Date.parse(x.sale_date)) / 86400e3) : null,
      untaxed: money(x.untaxed_amount), shipment_state: x.shipment_state, invoice_state: x.invoice_state,
    })),
  };
}

// ---------------------------------------------------------------- AR / AP
async function aging(side, limit) {
  await ready();
  const today = todayET();
  const n = lim(limit, 15);
  const base = `FROM valley.v_invoice WHERE side = $1 AND NOT (state = ANY($2)) AND net_to_pay <> 0`;
  const age = `$3::date - coalesce(due_date, invoice_date, $3::date)`;
  const [b, top, due] = await Promise.all([
    query(`SELECT
        coalesce(sum(net_to_pay) FILTER (WHERE ${age} <= 0),0) AS current,
        coalesce(sum(net_to_pay) FILTER (WHERE ${age} BETWEEN 1 AND 30),0) AS d1_30,
        coalesce(sum(net_to_pay) FILTER (WHERE ${age} BETWEEN 31 AND 60),0) AS d31_60,
        coalesce(sum(net_to_pay) FILTER (WHERE ${age} BETWEEN 61 AND 90),0) AS d61_90,
        coalesce(sum(net_to_pay) FILTER (WHERE ${age} > 90),0) AS d90_plus,
        coalesce(sum(net_to_pay),0) AS total, count(*)::int AS n ${base}`, [side, CLOSED_INVOICE, today]),
    query(`SELECT party_id, sum(net_to_pay) AS total, sum(net_to_pay) FILTER (WHERE ${age} > 0) AS past_due,
        min(coalesce(due_date, invoice_date)) AS oldest_due, count(*)::int AS n ${base} GROUP BY party_id ORDER BY 2 DESC LIMIT $4`, [side, CLOSED_INVOICE, today, n]),
    query(`SELECT coalesce(sum(net_to_pay) FILTER (WHERE coalesce(due_date, invoice_date) BETWEEN $3::date AND $3::date + 7),0) AS next7,
        coalesce(sum(net_to_pay) FILTER (WHERE coalesce(due_date, invoice_date) BETWEEN $3::date + 8 AND $3::date + 14),0) AS next8_14 ${base}`, [side, CLOSED_INVOICE, today]),
  ]);
  const names = await partyNames(top.rows.map((x) => x.party_id));
  const row = b.rows[0];
  const q = await openQuality(side);
  return {
    ...(await meta()), as_of: today,
    ...(q.estimate.invoices ? { estimated: true, open_amount_note: ESTIMATED_NOTE } : {}),
    open_amount_basis: q,
    ...(q.unverified_older.invoices ? { unverified_older_balances: q.unverified_older } : {}),
    open_invoices: row.n,
    aging: { current: money(row.current), d1_30: money(row.d1_30), d31_60: money(row.d31_60), d61_90: money(row.d61_90), d90_plus: money(row.d90_plus), total: money(row.total) },
    due_next_7_days: money(due.rows[0].next7), due_in_8_to_14_days: money(due.rows[0].next8_14),
    [side === 'out' ? 'largest_customers' : 'largest_suppliers']: top.rows.map((x) => ({
      party_id: x.party_id, name: nameOf(names, x.party_id), open: money(x.total), past_due: money(x.past_due || 0), oldest_due_date: x.oldest_due, invoices: x.n,
    })),
    basis: 'Open posted invoices as of today, aged by due date (Fulfil\'s due date, else the journal maturity date, else the invoice date). Credit notes subtract.',
  };
}

// Invoices (side 'out') or bills ('in') dated in the period: what was invoiced, credited, and how much of it is still
// open today. These follow the selected period; the aging above is always as of today.
export async function periodActivity(side, { from, to } = {}) {
  const r = range({ from, to });
  const [t, m] = await Promise.all([
    query(`SELECT coalesce(sum(net_total) FILTER (WHERE sign > 0),0) AS invoiced, count(*) FILTER (WHERE sign > 0)::int AS n,
        coalesce(-sum(net_total) FILTER (WHERE sign < 0),0) AS credited, count(*) FILTER (WHERE sign < 0)::int AS cn,
        coalesce(sum(net_to_pay) FILTER (WHERE NOT (state = ANY($4))),0) AS still_open,
        bool_or(to_pay_estimated) AS estimated
      FROM valley.v_invoice WHERE side = $1 AND state = ANY($5) AND invoice_date BETWEEN $2 AND $3`, [side, r.from, r.to, CLOSED_INVOICE, POSTED_INVOICE]),
    query(`SELECT to_char(date_trunc('month', invoice_date),'YYYY-MM') AS month, coalesce(sum(net_total),0) AS net,
        coalesce(sum(net_to_pay) FILTER (WHERE NOT (state = ANY($4))),0) AS still_open
      FROM valley.v_invoice WHERE side = $1 AND state = ANY($5) AND invoice_date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 1`, [side, r.from, r.to, CLOSED_INVOICE, POSTED_INVOICE]),
  ]);
  const x = t.rows[0];
  const net = Number(x.invoiced) - Number(x.credited);
  const days = Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86400e3) + 1;
  return {
    from: r.from, to: r.to, days,
    invoiced: money(x.invoiced), invoices: x.n, credited: money(x.credited), credit_notes: x.cn, net: money(net),
    still_open: money(x.still_open), settled: money(net - Number(x.still_open)),
    by_month: m.rows.map((y) => ({ month: y.month, net: money(y.net), still_open: money(y.still_open) })),
    ...(x.estimated ? { estimated: true } : {}),
    basis: 'Posted invoices dated in the period, tax included; credit notes subtract. "Still open" is what remains unpaid today; "settled" is the rest (paid or credited since).',
  };
}

const ESTIMATED_NOTE = 'Estimate: some open invoices have neither Fulfil\'s amount to pay nor journal lines synced yet, so posted invoices from the last 12 months count at their full total (part payments are not reflected). Older ones are left out and shown separately as unverified older balances.';
const UNVERIFIED_NOTE = 'Posted invoices older than 12 months that Fulfil still marks open, with no open amount or journal lines synced to confirm it. Most are probably paid; they are not included in the totals above.';

// How the open amounts were worked out: Fulfil's own amount to pay, unreconciled journal lines, or the 12-month estimate.
// Older invoices with neither are not counted, only reported here.
export async function openQuality(side) {
  const r = (await query(`SELECT
      coalesce(sum(net_to_pay) FILTER (WHERE to_pay_basis = 'fulfil'),0) AS fulfil, count(*) FILTER (WHERE to_pay_basis = 'fulfil' AND net_to_pay <> 0)::int AS fulfil_n,
      coalesce(sum(net_to_pay) FILTER (WHERE to_pay_basis = 'ledger'),0) AS ledger, count(*) FILTER (WHERE to_pay_basis = 'ledger' AND net_to_pay <> 0)::int AS ledger_n,
      coalesce(sum(net_to_pay) FILTER (WHERE to_pay_basis = 'estimate'),0) AS est, count(*) FILTER (WHERE to_pay_basis = 'estimate' AND net_to_pay <> 0)::int AS est_n,
      coalesce(sum(unverified_to_pay),0) AS unv, count(*) FILTER (WHERE unverified_to_pay <> 0)::int AS unv_n,
      min(invoice_date) FILTER (WHERE unverified_to_pay <> 0) AS unv_oldest
    FROM valley.v_invoice WHERE side = $1 AND NOT (state = ANY($2))`, [side, CLOSED_INVOICE])).rows[0];
  return {
    from_fulfil: { amount: money(r.fulfil), invoices: r.fulfil_n },
    from_journal: { amount: money(r.ledger), invoices: r.ledger_n },
    estimate: { amount: money(r.est), invoices: r.est_n },
    unverified_older: { amount: money(r.unv), invoices: r.unv_n, oldest_invoice_date: r.unv_oldest, note: UNVERIFIED_NOTE },
  };
}

export async function receivables({ limit, from, to } = {}) {
  const out = await aging('out', limit);
  const today = todayET();
  const last90 = await query(`SELECT coalesce(sum(net_total),0) AS v FROM valley.v_invoice WHERE side='out' AND state = ANY($1) AND invoice_date > $2::date - 90 AND invoice_date <= $2::date`, [POSTED_INVOICE, today]);
  const daily = Number(last90.rows[0].v) / 90;
  out.dso_days = daily > 0 ? Math.round(out.aging.total / daily) : null;
  if (from || to) {
    out.period = await periodActivity('out', { from, to });
    // DSO on the period's sales: open receivables today ÷ average daily invoicing in the period.
    const pd = out.period.net / out.period.days;
    out.period.dso_days = pd > 0 ? Math.round(out.aging.total / pd) : null;
  }
  return out;
}

export async function payables({ limit, from, to } = {}) {
  const out = await aging('in', limit);
  if (from || to) out.period = await periodActivity('in', { from, to });
  return out;
}

// ---------------------------------------------------------------- purchasing and receiving
export async function purchasing({ from, to, limit } = {}) {
  await ready();
  const r = range({ from, to });
  const n = lim(limit, 15);
  const today = todayET();
  const [monthly, open, suppliers, receipts, late, billed] = await Promise.all([
    query(`SELECT to_char(date_trunc('month', purchase_date),'YYYY-MM') AS m, count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v
      FROM valley.v_purchase WHERE state = ANY($3) AND purchase_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [r.from, r.to, [...OPEN_PO, 'done']]),
    query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_purchase WHERE state = ANY($1)`, [OPEN_PO]),
    query(`SELECT party_id, count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_purchase WHERE state = ANY($3) AND purchase_date BETWEEN $1 AND $2
      GROUP BY 1 ORDER BY 3 DESC LIMIT $4`, [r.from, r.to, [...OPEN_PO, 'done'], n]),
    query(`SELECT to_char(date_trunc('month', effective_date),'YYYY-MM') AS m, count(*)::int AS n FROM valley.shipment_in
      WHERE state = 'done' AND effective_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [r.from, r.to]),
    query(`SELECT id, number, party_id, planned_date, state FROM valley.shipment_in
      WHERE state NOT IN ('done','cancel','cancelled') AND planned_date < $1 ORDER BY planned_date LIMIT $2`, [today, n]),
    periodActivity('in', r),
  ]);
  const ordered = monthly.rows.reduce((t, x) => ({ n: t.n + x.n, v: t.v + Number(x.v) }), { n: 0, v: 0 });
  const names = await partyNames([...suppliers.rows.map((x) => x.party_id), ...late.rows.map((x) => x.party_id)]);
  return {
    ...(await meta()), from: r.from, to: r.to,
    period: {
      purchase_orders: ordered.n, ordered_untaxed: money(ordered.v),
      received_shipments: receipts.rows.reduce((t, x) => t + x.n, 0),
      supplier_bills: billed.invoices, billed_total: billed.net,
    },
    purchase_orders_by_month: monthly.rows.map((x) => ({ month: x.m, count: x.n, untaxed: money(x.v) })),
    open_purchase_orders: { as_of: today, count: open.rows[0].n, untaxed: money(open.rows[0].v) },
    top_suppliers: suppliers.rows.map((x) => ({ supplier_id: x.party_id, supplier: nameOf(names, x.party_id), purchase_orders: x.n, untaxed: money(x.v) })),
    receipts_by_month: receipts.rows.map((x) => ({ month: x.m, received_shipments: x.n })),
    late_receipts: late.rows.map((x) => ({ number: x.number, supplier: nameOf(names, x.party_id), planned_date: x.planned_date, days_late: Math.round((Date.parse(today) - Date.parse(x.planned_date)) / 86400e3), state: x.state })),
  };
}

// ---------------------------------------------------------------- inventory
export const PER_WAREHOUSE_UNAVAILABLE = 'Per-warehouse stock not available: Fulfil returned the same company-wide stock for every warehouse, so only the company total is shown, counted once. The breakdown will return once Fulfil reports real per-location stock.';

// Whether the snapshot on asOf has a real per-warehouse breakdown. When two or more warehouses came back with identical
// stock, Fulfil ignored the location filter: totals come from valley.v_inventory_company (each distinct result once).
export async function inventoryStatus(asOf) {
  const r = (await query('SELECT locations, distinct_results, duplicated FROM valley.v_inventory_status WHERE as_of = $1', [asOf])).rows[0];
  if (!r) return { per_warehouse_available: false, locations: 0 };
  return r.duplicated
    ? { per_warehouse_available: false, locations: r.locations, identical_results: r.locations - r.distinct_results + 1, note: PER_WAREHOUSE_UNAVAILABLE }
    : { per_warehouse_available: true, locations: r.locations };
}

export async function inventory({ query: q, location_id, limit } = {}) {
  await ready();
  const n = lim(limit, 20, 200);
  const last = (await query('SELECT max(as_of) AS d FROM valley.inventory_snapshot')).rows[0].d;
  if (!last) return { ...(await meta()), note: 'No inventory snapshot yet. It is taken nightly from Fulfil.' };
  const status = await inventoryStatus(last);
  // One warehouse's own rows only when Fulfil gave a real breakdown; otherwise the company figures, counted once.
  const byLocation = location_id && status.per_warehouse_available;
  const params = [last];
  let where = 'i.as_of = $1';
  if (byLocation) { params.push(Number(location_id)); where += ` AND i.location_id = $${params.length}`; }
  if (q) { params.push(`%${String(q).slice(0, 80)}%`); where += ` AND (p.code ILIKE $${params.length} OR p.name ILIKE $${params.length})`; }
  const source = byLocation ? 'valley.inventory_snapshot' : 'valley.v_inventory_company';
  const today = todayET();
  const [total, byLoc, top] = await Promise.all([
    query(`SELECT count(*)::int AS skus, coalesce(sum(i.quantity),0) AS q, coalesce(sum(i.value),0) AS v
      FROM ${source} i LEFT JOIN valley.product p ON p.id = i.product_id WHERE ${where}`, params),
    status.per_warehouse_available
      ? query(`SELECT i.location_id, l.name, count(*)::int AS skus, coalesce(sum(i.value),0) AS v, coalesce(sum(i.quantity),0) AS q
          FROM valley.inventory_snapshot i LEFT JOIN valley.location l ON l.id = i.location_id LEFT JOIN valley.product p ON p.id = i.product_id
          WHERE ${where} GROUP BY 1,2 ORDER BY 4 DESC`, params)
      : { rows: [] },
    query(`SELECT i.product_id, p.code, p.name, sum(i.quantity) AS q, sum(i.value) AS v, max(i.unit_cost) AS cost,
        (SELECT sum(net_quantity) FROM valley.v_invoice_line vl WHERE vl.product_id = i.product_id AND vl.side='out' AND vl.invoice_state = ANY($${params.length + 2})
           AND vl.invoice_date > $${params.length + 3}::date - 30 AND vl.invoice_date <= $${params.length + 3}::date) AS sold30
      FROM ${source} i LEFT JOIN valley.product p ON p.id = i.product_id
      WHERE ${where} GROUP BY 1,2,3 ORDER BY 5 DESC NULLS LAST LIMIT $${params.length + 1}`, [...params, n, POSTED_INVOICE, today]),
  ]);
  const t = total.rows[0];
  return {
    stock_scope: STOCK_SCOPE, stock_scope_note: STOCK_SCOPE_NOTE,
    ...(await meta()), snapshot_date: last,
    total_value: money(t.v),
    total_quantity: qty(t.q),
    skus: t.skus,
    per_warehouse: status,
    by_warehouse: status.per_warehouse_available
      ? byLoc.rows.map((x) => ({ location_id: x.location_id, warehouse: x.name, skus: x.skus, quantity: qty(x.q), value: money(x.v) }))
      : [],
    ...(location_id && !byLocation ? { location_filter_ignored: 'Per-warehouse stock is not available, so this shows company totals.' } : {}),
    top_products_by_value: top.rows.map((x) => {
      const sold = Number(x.sold30 || 0);
      return { product_id: x.product_id, sku: x.code, product: x.name, on_hand: qty(x.q), unit_cost: money(x.cost), value: money(x.v), sold_last_30_days: qty(sold), days_of_supply: sold > 0 ? Math.round(Number(x.q) / (sold / 30)) : null };
    }),
    basis: status.per_warehouse_available
      ? 'On hand per warehouse (including sub-locations) valued at Fulfil cost price, taken nightly. Company totals add the warehouses.'
      : 'Company-wide on hand valued at Fulfil cost price, taken nightly, counted once (Fulfil did not give a per-warehouse breakdown).',
  };
}

// ---------------------------------------------------------------- customers
async function activeParties(from) {
  const r = await query(`SELECT DISTINCT party_id FROM (
      SELECT party_id FROM valley.v_sale WHERE sale_date >= $1 OR state = ANY($2)
      UNION SELECT party_id FROM valley.v_invoice WHERE invoice_date >= $1 AND side = 'out') x WHERE party_id IS NOT NULL`, [from, OPEN_SALE]);
  return r.rows.map((x) => x.party_id);
}

export async function customers({ query: q, from, to, limit } = {}) {
  await ready();
  const r = range({ from, to });
  const n = lim(limit, 20, 100);
  let ids = await activeParties(backfillFrom());
  let names;
  if (q) {
    const needle = String(q).toLowerCase().slice(0, 80);
    names = await partyNames(ids);
    ids = ids.filter((id) => (names.get(id) || '').toLowerCase().includes(needle));
    if (!ids.length) return { ...(await meta()), customers: [], note: `No customer with activity since ${backfillFrom()} matches "${String(q).slice(0, 80)}".` };
  }
  const stats = await query(`
    WITH inv AS (SELECT party_id, sum(net_untaxed) AS v FROM valley.v_invoice WHERE side='out' AND state = ANY($4) AND invoice_date BETWEEN $2 AND $3 GROUP BY 1),
         so AS (SELECT party_id, sum(untaxed_amount) AS v FROM valley.v_sale WHERE state = ANY($5) AND sale_date BETWEEN $2 AND $3 GROUP BY 1),
         ar AS (SELECT party_id, sum(net_to_pay) AS v FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($6)) AND net_to_pay <> 0 GROUP BY 1),
         lo AS (SELECT party_id, max(sale_date) AS d FROM valley.v_sale WHERE state = ANY($5) GROUP BY 1)
    SELECT p.id, coalesce(inv.v,0) AS invoiced, coalesce(so.v,0) AS booked, coalesce(ar.v,0) AS open_ar, lo.d AS last_order
    FROM unnest($1::bigint[]) AS p(id)
      LEFT JOIN inv ON inv.party_id = p.id LEFT JOIN so ON so.party_id = p.id LEFT JOIN ar ON ar.party_id = p.id LEFT JOIN lo ON lo.party_id = p.id
    ORDER BY invoiced DESC, booked DESC, p.id LIMIT $7`, [ids, r.from, r.to, POSTED_INVOICE, BOOKED_SALE, CLOSED_INVOICE, n]);
  names = names || (await partyNames(stats.rows.map((x) => x.id)));
  return {
    ...(await meta()), from: r.from, to: r.to,
    customers: stats.rows.map((x) => ({ customer_id: x.id, name: nameOf(names, x.id), invoiced_revenue: money(x.invoiced), orders_booked: money(x.booked), open_receivable: money(x.open_ar), last_order_date: x.last_order })),
  };
}

export async function customer({ customer_id, from, to } = {}) {
  await ready();
  const id = Number(customer_id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'customer_id is required (find it with valley_customers).');
  const r = range({ from, to });
  const names = await partyNames([id]);
  if (!names.has(id)) throw new HttpError(404, 'No such customer in Valley data.');
  const [monthly, products, orders, ar] = await Promise.all([
    sales({ from: r.from, to: r.to, group_by: 'month', customer_id: id }),
    sales({ from: r.from, to: r.to, group_by: 'product', customer_id: id, limit: 10 }),
    query(`SELECT number, sale_date, untaxed_amount, shipment_state, invoice_state FROM valley.v_sale WHERE party_id = $1 AND state = ANY($2) ORDER BY sale_date`, [id, OPEN_SALE]),
    query(`SELECT number, invoice_date, due_date, net_to_pay, $3::date - coalesce(due_date, invoice_date) AS days_past_due
      FROM valley.v_invoice WHERE party_id = $1 AND side='out' AND NOT (state = ANY($2)) AND net_to_pay <> 0 ORDER BY coalesce(due_date, invoice_date)`, [id, CLOSED_INVOICE, todayET()]),
  ]);
  return {
    ...(await meta()), customer_id: id, name: names.get(id), from: r.from, to: r.to,
    totals: monthly.totals, by_month: monthly.rows, top_products: products.rows,
    open_orders: orders.rows.map((x) => ({ number: x.number, sale_date: x.sale_date, untaxed: money(x.untaxed_amount), shipment_state: x.shipment_state, invoice_state: x.invoice_state })),
    open_invoices: ar.rows.map((x) => ({ number: x.number, invoice_date: x.invoice_date, due_date: x.due_date, open: money(x.net_to_pay), days_past_due: Math.max(0, x.days_past_due) })),
  };
}

// ---------------------------------------------------------------- ledger

export async function ledger({ from, to, group_by = 'account', account_code } = {}) {
  await ready();
  const r = range({ from, to });
  if (!['account', 'month'].includes(group_by)) throw new HttpError(400, 'group_by must be account or month.');
  const params = [r.from, r.to];
  let where = `coalesce(ml.date, m.date) BETWEEN $1 AND $2 AND (m.state IS NULL OR m.state = 'posted')`;
  if (account_code) { params.push(`${String(account_code).replace(/[%_]/g, '').slice(0, 20)}%`); where += ` AND a.code LIKE $${params.length}`; }
  const monthCol = group_by === 'month' ? `to_char(date_trunc('month', coalesce(ml.date, m.date)),'YYYY-MM')` : 'NULL';
  const rows = await query(`
    SELECT ${monthCol} AS month, a.id, a.code, a.name,
      coalesce(sum(ml.debit),0) AS debit, coalesce(sum(ml.credit),0) AS credit
    FROM valley.v_move_line ml
      LEFT JOIN valley.move m ON m.id = ml.move_id
      LEFT JOIN valley.account a ON a.id = ml.account_id
    WHERE ${where}
    GROUP BY 1,2,3,4 ORDER BY 1 NULLS FIRST, 3 LIMIT 500`, params);
  const cats = await accountCategories();
  const totals = {};
  const list = rows.rows.map((x) => {
    const cat = cats.get(x.id)?.category || null;
    const net = Number(x.debit) - Number(x.credit);
    if (cat) totals[cat] = (totals[cat] || 0) + net;
    return { ...(group_by === 'month' ? { month: x.month } : {}), account_id: x.id, code: x.code, account: x.name, category: cat, category_guessed: !!cats.get(x.id)?.guessed, debit: money(x.debit), credit: money(x.credit), net_debit: money(net) };
  });
  return {
    ...(await meta()), from: r.from, to: r.to, group_by,
    totals_by_category: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, money(v)])),
    rows: list,
    basis: 'Posted journal items. net_debit = debit - credit (revenue shows as negative). Categories come from Admin → Valley accounts; unmapped accounts are guessed from their type, name and number (category_guessed).',
  };
}
