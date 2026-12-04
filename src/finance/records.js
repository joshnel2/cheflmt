// Record-level reads over Valley's synced Fulfil data: sales orders, customer and supplier invoices, purchase orders
// and suppliers, each with filters, and the lines of one document when it is looked up by number. Read-only; reached
// only through MCP tools that require the Valley data permission (src/tools.js, src/finance/access.js).
import { HttpError } from '../http.js';
import { query } from './db.js';
import { open } from './secure.js';
import { todayET, backfillFrom } from './sync.js';
import { ready, meta, range, money, qty, lim, partyNames, nameOf, OPEN_SALE, BOOKED_SALE, CLOSED_INVOICE, POSTED_INVOICE, OPEN_PO } from './queries.js';

const ymd = /^\d{4}-\d{2}-\d{2}$/;
const days = (from, to) => (from && to ? Math.round((Date.parse(to) - Date.parse(from)) / 86400e3) : null);
const reveal = (enc) => { if (!enc) return null; try { return open(enc); } catch { return null; } };
const num = (v, name) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${name} must be a whole number.`);
  return n;
};
const oneOf = (v, list, d, name) => {
  if (v === undefined || v === null || v === '') return d;
  if (!list.includes(v)) throw new HttpError(400, `${name} must be one of: ${list.join(', ')}.`);
  return v;
};
// Date window only when the caller gave one, or when listing everything (then the default five months).
function window(args, needDefault) {
  if (args.from || args.to || needDefault) {
    if ((args.from && !ymd.test(args.from)) || (args.to && !ymd.test(args.to))) throw new HttpError(400, 'Dates must be YYYY-MM-DD.');
    return range({ from: args.from, to: args.to });
  }
  return null;
}

class Where {
  constructor() { this.parts = []; this.params = []; }
  add(sql, ...vals) {
    let s = sql;
    for (const v of vals) { this.params.push(v); const k = `$${this.params.length}`; s = s.replace('?', () => k); }
    this.parts.push(s);
    return this;
  }
  get sql() { return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : ''; }
  // The filter's params plus extra trailing ones, and their placeholders.
  with(...extra) { const at = this.params.length; return { params: [...this.params, ...extra], ph: extra.map((_, i) => `$${at + i + 1}`) }; }
}

async function productInfo(ids) {
  const list = [...new Set(ids.filter((x) => x !== null && x !== undefined).map(Number))];
  if (!list.length) return new Map();
  const r = await query('SELECT id, code, name FROM valley.product WHERE id = ANY($1)', [list]);
  return new Map(r.rows.map((x) => [Number(x.id), x]));
}

async function linesOf(table, fk, id, extra = '') {
  const r = await query(`SELECT id, product_id, description_enc, type, quantity, unit_price, amount${extra} FROM valley.${table} WHERE ${fk} = $1 ORDER BY id`, [id]);
  const prods = await productInfo(r.rows.map((x) => x.product_id));
  return r.rows.map((x) => {
    const p = prods.get(Number(x.product_id));
    return {
      product_id: x.product_id, sku: p?.code || null, product: p?.name || null, description: reveal(x.description_enc), type: x.type,
      quantity: qty(x.quantity), unit_price: money(x.unit_price), amount: money(x.amount),
      ...(x.delivery_date !== undefined ? { delivery_date: x.delivery_date } : {}),
    };
  });
}

// ---------------------------------------------------------------- sales orders
export async function orders(args = {}) {
  await ready();
  const status = oneOf(args.status, ['open', 'booked', 'all'], 'all', 'status');
  const n = lim(args.limit, 25, 200);
  const number = args.number ? String(args.number).trim().slice(0, 60) : null;
  const w = new Where();
  if (number) w.add('upper(s.number) = upper(?)', number);
  if (status === 'open') w.add('s.state = ANY(?)', OPEN_SALE);
  if (status === 'booked') w.add('s.state = ANY(?)', BOOKED_SALE);
  const cust = num(args.customer_id, 'customer_id');
  if (cust !== null) w.add('s.party_id = ?', cust);
  const prod = num(args.product_id, 'product_id');
  if (prod !== null) w.add('EXISTS (SELECT 1 FROM valley.sale_line l WHERE l.sale_id = s.id AND l.product_id = ?)', prod);
  const r = number ? null : window(args, status !== 'open');
  if (r) w.add('s.sale_date BETWEEN ? AND ?', r.from, r.to);
  const page = w.with(n);
  const [rows, tot] = await Promise.all([
    query(`SELECT s.id, s.number, s.reference_enc, s.party_id, s.sale_date, s.state, s.untaxed_amount, s.total_amount, s.shipment_state, s.invoice_state
      FROM valley.v_sale s ${w.sql} ORDER BY s.sale_date DESC NULLS LAST, s.id DESC LIMIT ${page.ph[0]}`, page.params),
    query(`SELECT count(*)::int AS n, coalesce(sum(s.untaxed_amount),0) AS v FROM valley.v_sale s ${w.sql}`, w.params),
  ]);
  const names = await partyNames(rows.rows.map((x) => x.party_id));
  const today = todayET();
  const list = rows.rows.map((x) => ({
    sale_id: x.id, number: x.number, customer_reference: reveal(x.reference_enc), customer_id: x.party_id, customer: nameOf(names, x.party_id),
    sale_date: x.sale_date, state: x.state, shipment_state: x.shipment_state, invoice_state: x.invoice_state,
    days_open: OPEN_SALE.includes(x.state) ? days(x.sale_date, today) : null,
    untaxed: money(x.untaxed_amount), total: money(x.total_amount),
  }));
  if (number && list.length === 1) list[0].lines = await linesOf('sale_line', 'sale_id', list[0].sale_id);
  return {
    ...(await meta()), ...(r ? { from: r.from, to: r.to } : {}), status,
    matching: tot.rows[0].n, untaxed_total: money(tot.rows[0].v), orders: list,
    ...(number && !list.length ? { note: `No sales order numbered "${number}" in the synced data (history from ${backfillFrom()}).` } : {}),
    definitions: 'open = confirmed or processing; booked = confirmed, processing or done; all = every state including drafts and cancelled. Amounts in USD; untaxed is before tax. Lines are included when one order is looked up by number.',
  };
}

// ---------------------------------------------------------------- customer and supplier invoices
export async function invoices(args = {}) {
  await ready();
  const side = oneOf(args.side, ['customer', 'supplier'], 'customer', 'side');
  const status = oneOf(args.status, ['open', 'posted', 'all'], 'open', 'status');
  const n = lim(args.limit, 25, 200);
  const number = args.number ? String(args.number).trim().slice(0, 60) : null;
  const today = todayET();
  const w = new Where().add('i.side = ?', side === 'customer' ? 'out' : 'in');
  if (number) w.add('upper(i.number) = upper(?)', number);
  if (status === 'open') { w.add('NOT (i.state = ANY(?))', CLOSED_INVOICE); w.add('i.net_to_pay <> 0'); }
  if (status === 'posted') w.add('i.state = ANY(?)', POSTED_INVOICE);
  const party = num(args.party_id, 'party_id');
  if (party !== null) w.add('i.party_id = ?', party);
  if (args.overdue_only === true) w.add('coalesce(i.due_date, i.invoice_date) < ?::date', today);
  const r = number ? null : window(args, status !== 'open');
  if (r) w.add('i.invoice_date BETWEEN ? AND ?', r.from, r.to);
  const page = w.with(n);
  const sums = w.with(CLOSED_INVOICE);
  const [rows, tot] = await Promise.all([
    query(`SELECT i.id, i.number, i.reference_enc, i.type, i.party_id, i.invoice_date, i.due_date, i.state, i.net_untaxed, i.net_total, i.net_to_pay
      FROM valley.v_invoice i ${w.sql} ORDER BY ${status === 'open' ? 'coalesce(i.due_date, i.invoice_date) ASC NULLS LAST' : 'i.invoice_date DESC NULLS LAST'}, i.id DESC LIMIT ${page.ph[0]}`, page.params),
    query(`SELECT count(*)::int AS n, coalesce(sum(i.net_total),0) AS total, coalesce(sum(i.net_to_pay) FILTER (WHERE NOT (i.state = ANY(${sums.ph[0]}))),0) AS open
      FROM valley.v_invoice i ${w.sql}`, sums.params),
  ]);
  const names = await partyNames(rows.rows.map((x) => x.party_id));
  const who = side === 'customer' ? 'customer' : 'supplier';
  const list = rows.rows.map((x) => {
    const due = x.due_date || x.invoice_date;
    const isOpen = !CLOSED_INVOICE.includes(x.state) && Number(x.net_to_pay) !== 0;
    return {
      invoice_id: x.id, number: x.number, reference: reveal(x.reference_enc), credit_note: String(x.type || '').includes('credit_note'),
      [`${who}_id`]: x.party_id, [who]: nameOf(names, x.party_id), invoice_date: x.invoice_date, due_date: x.due_date, state: x.state,
      untaxed: money(x.net_untaxed), total: money(x.net_total), open: isOpen ? money(x.net_to_pay) : 0,
      days_past_due: isOpen && due && due < today ? days(due, today) : 0,
    };
  });
  if (number && list.length === 1) {
    list[0].lines = (await linesOf('invoice_line', 'invoice_id', list[0].invoice_id)).map((l) => (list[0].credit_note ? { ...l, amount: l.amount === null ? null : -l.amount } : l));
  }
  return {
    ...(await meta()), ...(r ? { from: r.from, to: r.to } : {}), side, status,
    matching: tot.rows[0].n, total: money(tot.rows[0].total), open_total: money(tot.rows[0].open), invoices: list,
    ...(number && !list.length ? { note: `No ${who} invoice numbered "${number}" in the synced data (history from ${backfillFrom()}).` } : {}),
    definitions: `side customer = what customers owe Valley (receivables); supplier = bills Valley owes (payables). open = posted and not fully paid; posted = posted or paid. Credit notes are negative. Due date falls back to the invoice date. These figures come straight from invoices and do not depend on the account mapping.`,
  };
}

// ---------------------------------------------------------------- purchase orders
export async function purchaseOrders(args = {}) {
  await ready();
  const status = oneOf(args.status, ['open', 'all'], 'all', 'status');
  const n = lim(args.limit, 25, 200);
  const number = args.number ? String(args.number).trim().slice(0, 60) : null;
  const w = new Where();
  if (number) w.add('upper(p.number) = upper(?)', number);
  if (status === 'open') w.add('p.state = ANY(?)', OPEN_PO);
  const sup = num(args.supplier_id, 'supplier_id');
  if (sup !== null) w.add('p.party_id = ?', sup);
  const prod = num(args.product_id, 'product_id');
  if (prod !== null) w.add('EXISTS (SELECT 1 FROM valley.purchase_line l WHERE l.purchase_id = p.id AND l.product_id = ?)', prod);
  const r = number ? null : window(args, status !== 'open');
  if (r) w.add('p.purchase_date BETWEEN ? AND ?', r.from, r.to);
  const page = w.with(n);
  const [rows, tot] = await Promise.all([
    query(`SELECT p.id, p.number, p.reference_enc, p.party_id, p.purchase_date, p.state, p.untaxed_amount, p.total_amount, p.shipment_state, p.invoice_state
      FROM valley.v_purchase p ${w.sql} ORDER BY p.purchase_date DESC NULLS LAST, p.id DESC LIMIT ${page.ph[0]}`, page.params),
    query(`SELECT count(*)::int AS n, coalesce(sum(p.untaxed_amount),0) AS v FROM valley.v_purchase p ${w.sql}`, w.params),
  ]);
  const names = await partyNames(rows.rows.map((x) => x.party_id));
  const today = todayET();
  const list = rows.rows.map((x) => ({
    purchase_id: x.id, number: x.number, reference: reveal(x.reference_enc), supplier_id: x.party_id, supplier: nameOf(names, x.party_id),
    purchase_date: x.purchase_date, state: x.state, shipment_state: x.shipment_state, invoice_state: x.invoice_state,
    days_open: OPEN_PO.includes(x.state) ? days(x.purchase_date, today) : null,
    untaxed: money(x.untaxed_amount), total: money(x.total_amount),
  }));
  if (number && list.length === 1) list[0].lines = await linesOf('purchase_line', 'purchase_id', list[0].purchase_id, ', delivery_date');
  return {
    ...(await meta()), ...(r ? { from: r.from, to: r.to } : {}), status,
    matching: tot.rows[0].n, untaxed_total: money(tot.rows[0].v), purchase_orders: list,
    ...(number && !list.length ? { note: `No purchase order numbered "${number}" in the synced data (history from ${backfillFrom()}).` } : {}),
    definitions: 'open = confirmed or processing; all = every state. Amounts in USD; untaxed is before tax. Lines (with delivery dates) are included when one PO is looked up by number.',
  };
}

// ---------------------------------------------------------------- suppliers
export async function suppliers(args = {}) {
  await ready();
  const r = range({ from: args.from, to: args.to });
  const n = lim(args.limit, 20, 100);
  const ids = (await query(`SELECT DISTINCT party_id FROM (
      SELECT party_id FROM valley.v_purchase WHERE purchase_date >= $1 OR state = ANY($2)
      UNION SELECT party_id FROM valley.v_invoice WHERE invoice_date >= $1 AND side = 'in') x WHERE party_id IS NOT NULL`, [backfillFrom(), OPEN_PO])).rows.map((x) => Number(x.party_id));
  let pick = ids;
  let names = null;
  if (args.query) {
    const needle = String(args.query).toLowerCase().slice(0, 80);
    names = await partyNames(ids);
    pick = ids.filter((id) => (names.get(id) || '').toLowerCase().includes(needle));
    if (!pick.length) return { ...(await meta()), suppliers: [], note: `No supplier with activity since ${backfillFrom()} matches "${String(args.query).slice(0, 80)}".` };
  }
  const stats = await query(`
    WITH po AS (SELECT party_id, sum(untaxed_amount) AS v, count(*)::int AS n FROM valley.v_purchase WHERE state = ANY($4) AND purchase_date BETWEEN $2 AND $3 GROUP BY 1),
         ap AS (SELECT party_id, sum(net_to_pay) AS v FROM valley.v_invoice WHERE side = 'in' AND NOT (state = ANY($5)) AND net_to_pay <> 0 GROUP BY 1),
         lo AS (SELECT party_id, max(purchase_date) AS d FROM valley.v_purchase WHERE state = ANY($4) GROUP BY 1)
    SELECT p.id, coalesce(po.v,0) AS ordered, coalesce(po.n,0) AS pos, coalesce(ap.v,0) AS open_ap, lo.d AS last_po
    FROM unnest($1::bigint[]) AS p(id) LEFT JOIN po ON po.party_id = p.id LEFT JOIN ap ON ap.party_id = p.id LEFT JOIN lo ON lo.party_id = p.id
    ORDER BY ordered DESC, open_ap DESC, p.id LIMIT $6`, [pick, r.from, r.to, [...OPEN_PO, 'done'], CLOSED_INVOICE, n]);
  names = names || (await partyNames(stats.rows.map((x) => x.id)));
  return {
    ...(await meta()), from: r.from, to: r.to,
    suppliers: stats.rows.map((x) => ({ supplier_id: Number(x.id), name: nameOf(names, x.id), purchases_ordered: money(x.ordered), purchase_orders: x.pos, open_payable: money(x.open_ap), last_purchase_date: x.last_po })),
  };
}
