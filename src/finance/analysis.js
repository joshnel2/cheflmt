// Deeper Valley analysis used by the dashboard pages, Steve's dashboard and the MCP tools: margin and COGS, cash and
// the 13-week forecast, budget vs actual, statements and reconciliation checks, plus drill-down lists.
// Everything is read-only and reached only after a finance-permission check.
import { HttpError } from '../http.js';
import { query } from './db.js';
import { todayET, backfillFrom } from './sync.js';
import {
  ready, range, meta, money, qty, lim, partyNames, nameOf, BOOKED_SALE, OPEN_SALE, POSTED_INVOICE, CLOSED_INVOICE, OPEN_PO,
} from './queries.js';
import { incomeStatement, categoryBalances, monthEndSeries, accountsInCategory, accountCategories, accountNet, natural, historyStart } from './ledger.js';

const DAY = 86400e3;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
const mondayOf = (d) => { const t = new Date(`${d}T00:00:00Z`); return addDays(d, -((t.getUTCDay() + 6) % 7)); };

// Calendar months overlapping [from, to], each cut to the range.
export function monthsIn(from, to) {
  const out = [];
  let m = `${from.slice(0, 7)}-01`;
  while (m <= to) {
    const next = new Date(`${m}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const end = addDays(next.toISOString().slice(0, 10), -1);
    out.push({ month: m.slice(0, 7), start: m < from ? from : m, end: end > to ? to : end });
    m = next.toISOString().slice(0, 10);
  }
  return out;
}

// ---------------------------------------------------------------- margin & COGS
// Two views: the ledger (revenue and COGS accounts, once COGS accounts exist or are mapped) and an operational
// estimate per invoice line (quantity × the cost Fulfil recorded on the month's customer shipments for that product,
// or the product's current cost when there were none).
async function marginLines(from, to) {
  const r = await query(`
    WITH cost AS (
      SELECT m.product_id, to_char(date_trunc('month', m.effective_date), 'YYYY-MM') AS month,
        sum(m.quantity * m.cost_price) / nullif(sum(m.quantity), 0) AS unit_cost
      FROM valley.stock_move m JOIN valley.location l ON l.id = m.to_location_id
      WHERE m.state = 'done' AND l.type = 'customer' AND m.cost_price IS NOT NULL AND m.effective_date BETWEEN $1 AND $2
      GROUP BY 1, 2)
    SELECT to_char(date_trunc('month', vl.invoice_date), 'YYYY-MM') AS month, vl.product_id, vl.party_id,
      sum(vl.net_amount) AS revenue,
      sum(vl.net_quantity * coalesce(c.unit_cost, p.cost_price, 0)) AS cost,
      sum(vl.net_quantity) AS quantity,
      bool_or(vl.product_id IS NOT NULL AND c.unit_cost IS NULL AND p.cost_price IS NULL) AS missing_cost
    FROM valley.v_invoice_line vl
      LEFT JOIN cost c ON c.product_id = vl.product_id AND c.month = to_char(date_trunc('month', vl.invoice_date), 'YYYY-MM')
      LEFT JOIN valley.product p ON p.id = vl.product_id
    WHERE vl.side = 'out' AND vl.invoice_state = ANY($3) AND vl.invoice_date BETWEEN $1 AND $2 AND coalesce(vl.type, 'line') = 'line'
    GROUP BY 1, 2, 3`, [from, to, POSTED_INVOICE]);
  return r.rows.map((x) => ({ month: x.month, product_id: x.product_id, party_id: x.party_id, revenue: Number(x.revenue), cost: Number(x.cost), quantity: Number(x.quantity), missing_cost: x.missing_cost }));
}

function roll(lines, keyFn) {
  const m = new Map();
  for (const l of lines) {
    const k = keyFn(l);
    const cur = m.get(k) || { key: k, revenue: 0, cost: 0, quantity: 0, missing_cost: false };
    cur.revenue += l.revenue;
    cur.cost += l.cost;
    cur.quantity += l.quantity;
    cur.missing_cost = cur.missing_cost || l.missing_cost;
    m.set(k, cur);
  }
  return [...m.values()].map((x) => ({ ...x, gross_profit: x.revenue - x.cost, gm_pct: pct(x.revenue - x.cost, x.revenue) }));
}

// COGS for a range: from the ledger when there are COGS accounts, otherwise the operational estimate.
export async function cogsBetween(from, to) {
  const is = await incomeStatement(from, to);
  if (is.has_cogs_accounts && is.months.some((m) => m.cogs)) return { cogs: is.months.reduce((t, m) => t + m.cogs, 0), basis: 'ledger' };
  const lines = await marginLines(from, to);
  return { cogs: lines.reduce((t, l) => t + l.cost, 0), basis: 'estimate' };
}

export async function margin({ from, to, limit } = {}) {
  await ready();
  const r = range({ from, to });
  const n = lim(limit, 15, 100);
  const [is, lines] = await Promise.all([incomeStatement(r.from, r.to), marginLines(r.from, r.to)]);
  const ledgerByMonth = new Map(is.months.map((m) => [m.month, m]));
  const estByMonth = new Map(roll(lines, (l) => l.month).map((m) => [m.key, m]));
  const useLedger = is.has_cogs_accounts && is.months.some((m) => m.cogs && m.revenue);
  const byMonth = monthsIn(r.from, r.to).map(({ month }) => {
    const L = ledgerByMonth.get(month);
    const E = estByMonth.get(month);
    return {
      month,
      ledger: L ? { revenue: money(L.revenue), cogs: money(L.cogs), gross_profit: money(L.gross_profit), gm_pct: L.gross_margin_pct === null ? null : Math.round(L.gross_margin_pct * 10) / 10 } : null,
      estimate: E ? { revenue: money(E.revenue), cogs: money(E.cost), gross_profit: money(E.gross_profit), gm_pct: E.gm_pct } : null,
    };
  });
  const products = roll(lines, (l) => l.product_id).sort((a, b) => b.revenue - a.revenue);
  const customers = roll(lines, (l) => l.party_id).sort((a, b) => b.revenue - a.revenue);
  const pids = [...new Set(products.map((p) => p.key).filter(Boolean))];
  const pr = pids.length ? await query('SELECT id, code, name FROM valley.product WHERE id = ANY($1)', [pids]) : { rows: [] };
  const pm = new Map(pr.rows.map((x) => [x.id, x]));
  const names = await partyNames(customers.slice(0, n).map((c) => c.key));
  const prod = (p) => ({ product_id: p.key, sku: pm.get(p.key)?.code || null, product: p.key ? pm.get(p.key)?.name || `Product #${p.key}` : 'Non-product lines (freight, fees…)', revenue: money(p.revenue), est_cogs: money(p.cost), gross_profit: money(p.gross_profit), gm_pct: p.gm_pct, quantity: qty(p.quantity), cost_missing: p.missing_cost });
  const total = lines.reduce((t, l) => ({ revenue: t.revenue + l.revenue, cost: t.cost + l.cost }), { revenue: 0, cost: 0 });
  const ledgerTotal = is.months.reduce((t, m) => ({ revenue: t.revenue + m.revenue, cogs: t.cogs + m.cogs }), { revenue: 0, cogs: 0 });
  return {
    ...(await meta()), from: r.from, to: r.to,
    basis: useLedger ? 'ledger' : 'estimate',
    totals: {
      ledger: useLedger ? { revenue: money(ledgerTotal.revenue), cogs: money(ledgerTotal.cogs), gross_profit: money(ledgerTotal.revenue - ledgerTotal.cogs), gm_pct: pct(ledgerTotal.revenue - ledgerTotal.cogs, ledgerTotal.revenue) } : null,
      estimate: { revenue: money(total.revenue), cogs: money(total.cost), gross_profit: money(total.revenue - total.cost), gm_pct: pct(total.revenue - total.cost, total.revenue) },
    },
    by_month: byMonth,
    top_products: products.slice(0, n).map(prod),
    thin_margin_products: products.filter((p) => p.key && p.revenue >= 100 && p.gm_pct !== null && p.gm_pct < 15).sort((a, b) => a.gm_pct - b.gm_pct).slice(0, n).map(prod),
    top_customers: customers.slice(0, n).map((c) => ({ customer_id: c.key, customer: nameOf(names, c.key), revenue: money(c.revenue), est_cogs: money(c.cost), gross_profit: money(c.gross_profit), gm_pct: c.gm_pct })),
    mapping_guessed: is.guessed_mapping,
    definitions: 'Ledger: revenue net of returns/discounts minus COGS accounts. Estimate: invoiced revenue minus quantity × the cost Fulfil recorded on that month\'s customer shipments (product cost price when none). Before tax.',
  };
}

// ---------------------------------------------------------------- cash and the 13-week forecast
export const CASH_STALE_NOTE = 'Bank activity not available from Fulfil, so balance may be stale.';

export async function cashNow(asOf = todayET()) {
  if (asOf < historyStart()) return { as_of: asOf, total: null, no_data: true, accounts: [] };
  const accounts = await accountsInCategory('cash', asOf);
  return { as_of: asOf, total: accounts.reduce((t, a) => t + a.balance, 0), accounts };
}

// Average weekly operating expense over the last 8 full weeks (a starting point for payroll, rent and other spending
// that has no bill in Fulfil yet).
async function suggestedWeeklyOther(today) {
  const end = addDays(mondayOf(today), -1);
  const start = addDays(end, -55);
  const [cats, net] = await Promise.all([accountCategories(), accountNet(start, end)]);
  let opex = 0;
  for (const [id, v] of net) if (cats.get(id)?.category === 'opex') opex += natural('opex', v.debit - v.credit);
  return Math.max(0, opex / 8);
}

export async function forecast({ other_weekly } = {}) {
  await ready();
  const today = todayET();
  const start = mondayOf(today);
  const weeks = Array.from({ length: 13 }, (_, i) => ({ week_start: addDays(start, i * 7), week_end: addDays(start, i * 7 + 6), ar: 0, ar_overdue: 0, orders: 0, ap: 0, ap_overdue: 0, purchases: 0, other: 0 }));
  const horizon = weeks.at(-1).week_end;
  const place = (date, field, amount, overdueField) => {
    if (!amount) return;
    if (date < start) { weeks[0][field] += amount; if (overdueField) weeks[0][overdueField] += amount; return; }
    if (date > horizon) return;
    weeks[Math.floor(daysBetween(start, date) / 7)][field] += amount;
  };
  const [ar, ap, so, po, cash, suggested] = await Promise.all([
    query(`SELECT coalesce(due_date, invoice_date + 30, $2::date) AS d, net_to_pay AS v FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($1)) AND net_to_pay <> 0`, [CLOSED_INVOICE, today]),
    query(`SELECT coalesce(due_date, invoice_date + 30, $2::date) AS d, net_to_pay AS v FROM valley.v_invoice WHERE side='in' AND NOT (state = ANY($1)) AND net_to_pay <> 0`, [CLOSED_INVOICE, today]),
    query(`SELECT greatest(coalesce(sale_date, $2::date), $2::date) + 37 AS d, coalesce(total_amount, untaxed_amount) AS v FROM valley.v_sale WHERE state = ANY($1) AND coalesce(invoice_state, 'none') = 'none'`, [OPEN_SALE, today]),
    query(`SELECT greatest(coalesce((SELECT max(delivery_date) FROM valley.purchase_line l WHERE l.purchase_id = p.id), p.purchase_date + 14, $2::date), $2::date) + 30 AS d,
        coalesce(p.total_amount, p.untaxed_amount) AS v
      FROM valley.v_purchase p WHERE p.state = ANY($1) AND coalesce(p.invoice_state, 'none') = 'none'`, [OPEN_PO, today]),
    cashNow(today),
    suggestedWeeklyOther(today),
  ]);
  for (const x of ar.rows) place(x.d, 'ar', Number(x.v), 'ar_overdue');
  for (const x of ap.rows) place(x.d, 'ap', Number(x.v), 'ap_overdue');
  for (const x of so.rows) place(x.d, 'orders', Number(x.v));
  for (const x of po.rows) place(x.d, 'purchases', Number(x.v));
  const other = other_weekly === undefined || other_weekly === null || other_weekly === '' ? suggested : Number(other_weekly);
  if (!Number.isFinite(other) || other < 0) throw new HttpError(400, 'other_weekly must be a positive number.');
  let bal = cash.total;
  let low = null;
  const out = weeks.map((w) => {
    w.other = other;
    const inflow = w.ar + w.orders;
    const outflow = w.ap + w.purchases + w.other;
    const opening = bal;
    bal = opening + inflow - outflow;
    const row = {
      week_start: w.week_start, opening: money(opening),
      inflow_receivables: money(w.ar), inflow_open_orders: money(w.orders), inflow_total: money(inflow),
      outflow_payables: money(w.ap), outflow_purchase_orders: money(w.purchases), outflow_other: money(w.other), outflow_total: money(outflow),
      net: money(inflow - outflow), closing: money(bal),
      ...(w.ar_overdue ? { includes_overdue_receivables: money(w.ar_overdue) } : {}),
      ...(w.ap_overdue ? { includes_overdue_payables: money(w.ap_overdue) } : {}),
    };
    if (!low || bal < low.closing) low = { week_start: w.week_start, closing: money(bal) };
    return row;
  });
  return {
    ...(await meta()),
    starting_cash: money(cash.total), cash_accounts: cash.accounts.length,
    other_weekly: money(other), other_weekly_suggested: money(suggested),
    weeks: out, lowest_week: low,
    weeks_below_zero: out.filter((w) => w.closing < 0).length,
    assumptions: [
      'Starts from today\'s balance of the cash and bank accounts.',
      'Open customer invoices are collected on their due date (Fulfil\'s due date, else the journal entry\'s maturity date, else the invoice date); overdue ones are counted in week 1.',
      'Open supplier bills are paid on their due date; overdue ones in week 1.',
      'Open sales orders not invoiced yet: invoiced about a week out and collected 30 days later.',
      'Open purchase orders not billed yet: paid 30 days after their latest delivery date (order date + 14 days when there is none).',
      `Other weekly spending (payroll, rent and costs with no bill in Fulfil): ${other === suggested ? 'the average weekly operating expense of the last 8 weeks' : 'the amount entered'}.`,
    ],
  };
}

// What Fulfil's journal holds. Bank activity, payroll and bill payments are kept outside Fulfil, so the journal has
// only invoices, stock moves and Amazon settlements: cash movement and operating expenses built on it are incomplete.
export const JOURNAL_NOTE = 'Fulfil\'s journal only has invoice, stock and Amazon entries posted. Bank deposits and withdrawals, payroll and bill payments are not in it, so cash movement here and operating expenses (and net income) are incomplete. Treat cash balances and cash in/out as partial until bank activity is posted in Fulfil.';
const MAX_WEEKS = 105;

export async function cash({ from, to, other_weekly } = {}) {
  await ready();
  const r = range({ from, to });
  const today = todayET();
  const cats = await accountCategories();
  const ids = [...cats.values()].filter((a) => a.category === 'cash').map((a) => a.id);
  // Weekly cash in/out across the selected period (the last ~2 years of it at most).
  let weekStart = mondayOf(r.from);
  if (daysBetween(weekStart, r.to) / 7 >= MAX_WEEKS) weekStart = mondayOf(addDays(r.to, -(MAX_WEEKS - 1) * 7));
  const nWeeks = Math.floor(daysBetween(weekStart, r.to) / 7) + 1;
  const [now, opening, closing, moves, series, fc, journals] = await Promise.all([
    cashNow(today),
    cashNow(addDays(r.from, -1)),
    cashNow(r.to),
    ids.length ? query(`SELECT to_char(date_trunc('week', coalesce(ml.date, m.date)), 'YYYY-MM-DD') AS w, coalesce(sum(ml.debit),0) AS cash_in, coalesce(sum(ml.credit),0) AS cash_out
      FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id
      WHERE ml.account_id = ANY($1) AND coalesce(ml.date, m.date) BETWEEN $2 AND $3 AND (m.state IS NULL OR m.state = 'posted') GROUP BY 1 ORDER BY 1`, [ids, [weekStart, r.from].sort().at(-1), r.to]) : { rows: [] },
    monthEndSeries(['cash'], monthsIn(r.from, r.to)),
    forecast({ other_weekly }),
    query(`SELECT coalesce(j.name, j.code, 'No journal') AS journal, j.type, count(DISTINCT m.id)::int AS entries
      FROM valley.move m LEFT JOIN valley.journal j ON j.id = m.journal_id
      WHERE m.date BETWEEN $1 AND $2 AND (m.state IS NULL OR m.state = 'posted') AND EXISTS (SELECT 1 FROM valley.v_move_line ml WHERE ml.move_id = m.id)
      GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`, [r.from, r.to]),
  ]);
  const byWeek = new Map(moves.rows.map((x) => [x.w, x]));
  const weekly = Array.from({ length: nWeeks }, (_, i) => {
    const w = addDays(weekStart, i * 7);
    const x = byWeek.get(w);
    return { week_start: w, cash_in: money(x?.cash_in || 0), cash_out: money(x?.cash_out || 0), net: money(Number(x?.cash_in || 0) - Number(x?.cash_out || 0)) };
  });
  const tin = weekly.reduce((t, w) => t + w.cash_in, 0);
  const tout = weekly.reduce((t, w) => t + w.cash_out, 0);
  return {
    ...(await meta()), from: r.from, to: r.to,
    cash_today: money(now.total), cash_today_as_of: today,
    accounts: now.accounts.map((a) => ({ ...a, balance: money(a.balance) })),
    cash_note: CASH_STALE_NOTE,
    period: {
      opening: money(opening.total), opening_as_of: opening.as_of, closing: money(closing.total), closing_as_of: closing.as_of, cash_in: money(tin), cash_out: money(tout),
      net_change: opening.no_data ? null : money(closing.total - opening.total),
      ...(opening.no_data ? { opening_note: `No balance before ${historyStart()}: the synced history starts ${backfillFrom()}.` } : {}),
    },
    month_end: series.map((x) => ({ month: x.month, cash: money(x.cash), partial: x.partial, ...(x.no_data ? { no_data: true } : {}) })),
    weekly_movement: weekly,
    weekly_movement_from: weekStart,
    forecast: fc,
    journals_in_period: journals.rows.map((x) => ({ journal: x.journal, type: x.type, entries: x.entries })),
    journal_note: JOURNAL_NOTE,
    accounts_note: now.accounts.some((a) => a.guessed) ? 'Cash accounts were picked from account names; an admin can correct them in Admin → Valley accounts.' : undefined,
  };
}

// ---------------------------------------------------------------- receivables / payables drill-downs
export async function collections({ limit } = {}) {
  await ready();
  const today = todayET();
  const r = await query(`SELECT id, number, party_id, invoice_date, due_date, net_to_pay, $2::date - coalesce(due_date, invoice_date) AS days
    FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($1)) AND net_to_pay > 0 AND $2::date - coalesce(due_date, invoice_date) > 0
    ORDER BY days DESC, net_to_pay DESC LIMIT $3`, [CLOSED_INVOICE, today, lim(limit, 25, 200)]);
  const names = await partyNames(r.rows.map((x) => x.party_id));
  return r.rows.map((x) => ({ number: x.number, customer_id: x.party_id, customer: nameOf(names, x.party_id), invoice_date: x.invoice_date, due_date: x.due_date, days_past_due: x.days, open: money(x.net_to_pay) }));
}

export async function payablesSchedule() {
  await ready();
  const today = todayET();
  const start = mondayOf(today);
  const r = await query(`SELECT coalesce(due_date, invoice_date + 30, $2::date) AS d, net_to_pay AS v, number, party_id
    FROM valley.v_invoice WHERE side='in' AND NOT (state = ANY($1)) AND net_to_pay <> 0`, [CLOSED_INVOICE, today]);
  const weeks = Array.from({ length: 8 }, (_, i) => ({ week_start: addDays(start, i * 7), due: 0, bills: 0 }));
  let overdue = 0;
  let overdueN = 0;
  let later = 0;
  const late = [];
  for (const x of r.rows) {
    const v = Number(x.v);
    if (x.d < today) { overdue += v; overdueN++; late.push(x); continue; }
    const i = Math.floor(daysBetween(start, x.d) / 7);
    if (i >= weeks.length) { later += v; continue; }
    weeks[i].due += v;
    weeks[i].bills++;
  }
  late.sort((a, b) => (a.d < b.d ? -1 : 1));
  const names = await partyNames(late.slice(0, 25).map((x) => x.party_id));
  return {
    overdue: money(overdue), overdue_bills: overdueN, after_8_weeks: money(later),
    weeks: weeks.map((w) => ({ week_start: w.week_start, due: money(w.due), bills: w.bills })),
    overdue_list: late.slice(0, 25).map((x) => ({ number: x.number, supplier: nameOf(names, x.party_id), due_date: x.d, days_overdue: daysBetween(x.d, today), open: money(x.v) })),
  };
}

export async function shippedNotInvoiced({ limit } = {}) {
  await ready();
  const today = todayET();
  const r = await query(`SELECT id, number, party_id, sale_date, untaxed_amount FROM valley.v_sale
    WHERE state = ANY($1) AND shipment_state = 'sent' AND coalesce(invoice_state, 'none') = 'none' ORDER BY untaxed_amount DESC NULLS LAST LIMIT $2`, [BOOKED_SALE, lim(limit, 20, 200)]);
  const names = await partyNames(r.rows.map((x) => x.party_id));
  return r.rows.map((x) => ({ number: x.number, customer: nameOf(names, x.party_id), sale_date: x.sale_date, days_since_order: x.sale_date ? daysBetween(x.sale_date, today) : null, untaxed: money(x.untaxed_amount) }));
}

// ---------------------------------------------------------------- inventory and purchasing drill-downs
export async function inventoryDetail({ from, to, limit } = {}) {
  await ready();
  const r = range({ from, to });
  const n = lim(limit, 15, 100);
  const today = todayET();
  const last = (await query('SELECT max(as_of) AS d FROM valley.inventory_snapshot')).rows[0].d;
  const [trend, gl, slow] = await Promise.all([
    query(`SELECT as_of, sum(value) AS v FROM valley.v_inventory_company WHERE as_of BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [r.from, r.to]),
    monthEndSeries(['inventory'], monthsIn(r.from, r.to)),
    last ? query(`SELECT i.product_id, p.code, p.name, sum(i.quantity) AS q, sum(i.value) AS v,
        (SELECT max(vl.invoice_date) FROM valley.v_invoice_line vl WHERE vl.product_id = i.product_id AND vl.side = 'out' AND vl.invoice_state = ANY($2)) AS last_sold
      FROM valley.v_inventory_company i LEFT JOIN valley.product p ON p.id = i.product_id
      WHERE i.as_of = $1 AND i.value > 0
      GROUP BY 1, 2, 3
      HAVING NOT EXISTS (SELECT 1 FROM valley.v_invoice_line vl WHERE vl.product_id = i.product_id AND vl.side = 'out' AND vl.invoice_state = ANY($2) AND vl.invoice_date > $3::date - 90)
      ORDER BY 5 DESC LIMIT $4`, [last, POSTED_INVOICE, today, n]) : { rows: [] },
  ]);
  const value = last ? Number((await query('SELECT coalesce(sum(value),0) AS v FROM valley.v_inventory_company WHERE as_of = $1', [last])).rows[0].v) : null;
  const c90 = await cogsBetween(addDays(today, -90), today);
  return {
    snapshot_date: last, value: money(value),
    snapshot_trend: trend.rows.map((x) => ({ as_of: x.as_of, value: money(x.v) })),
    ledger_month_end: gl.map((x) => ({ month: x.month, inventory: money(x.inventory), partial: x.partial, ...(x.no_data ? { no_data: true } : {}) })),
    cogs_last_90_days: money(c90.cogs), cogs_basis: c90.basis,
    turns_annualized: value && c90.cogs ? Math.round(((c90.cogs * 365) / 90 / value) * 10) / 10 : null,
    days_on_hand: value && c90.cogs ? Math.round(value / (c90.cogs / 90)) : null,
    slow_movers: slow.rows.map((x) => ({ product_id: x.product_id, sku: x.code, product: x.name, on_hand: qty(x.q), value: money(x.v), last_sold: x.last_sold })),
    slow_mover_value: money(slow.rows.reduce((t, x) => t + Number(x.v), 0)),
  };
}

export async function priceChanges({ from, to, limit } = {}) {
  await ready();
  const r = range({ from, to });
  const rows = await query(`
    WITH pl AS (
      SELECT l.product_id, p.purchase_date, l.unit_price, p.party_id,
        row_number() OVER (PARTITION BY l.product_id ORDER BY p.purchase_date, l.id) AS rn_first,
        row_number() OVER (PARTITION BY l.product_id ORDER BY p.purchase_date DESC, l.id DESC) AS rn_last,
        count(*) OVER (PARTITION BY l.product_id) AS n
      FROM valley.purchase_line l JOIN valley.v_purchase p ON p.id = l.purchase_id
      WHERE p.state = ANY($3) AND p.purchase_date BETWEEN $1 AND $2 AND l.unit_price IS NOT NULL AND l.unit_price > 0 AND l.product_id IS NOT NULL)
    SELECT pl.product_id, pr.code, pr.name, max(n) AS n,
      max(unit_price) FILTER (WHERE rn_first = 1) AS first_price, min(purchase_date) FILTER (WHERE rn_first = 1) AS first_date,
      max(unit_price) FILTER (WHERE rn_last = 1) AS last_price, max(purchase_date) FILTER (WHERE rn_last = 1) AS last_date
    FROM pl LEFT JOIN valley.product pr ON pr.id = pl.product_id GROUP BY 1, 2, 3 HAVING max(n) >= 2`, [r.from, r.to, [...OPEN_PO, 'done']]);
  return rows.rows
    .map((x) => ({ product_id: x.product_id, sku: x.code, product: x.name, purchases: Number(x.n), first_price: money(x.first_price), first_date: x.first_date, last_price: money(x.last_price), last_date: x.last_date, change_pct: pct(Number(x.last_price) - Number(x.first_price), Number(x.first_price)) }))
    .filter((x) => x.change_pct)
    .sort((a, b) => Math.abs(b.change_pct) - Math.abs(a.change_pct))
    .slice(0, lim(limit, 15, 100));
}

// ---------------------------------------------------------------- budget vs actual
export const NO_BUDGET = 'No budget entered in Fulfil yet';
export async function budget({ as_of } = {}) {
  await ready();
  const today = as_of && /^\d{4}-\d{2}-\d{2}$/.test(as_of) ? as_of : todayET();
  const st = (await query("SELECT phase FROM valley.sync_state WHERE model IN ('budget', 'budget_line')")).rows;
  // No usable budget is an empty state ("No budget entered in Fulfil yet"), never a table of zeros.
  const none = async (note) => ({ ...(await meta()), available: false, empty_state: NO_BUDGET, note, budgets: [] });
  if (st.some((x) => x.phase === 'unavailable')) return none('Budgets aren\'t available from this Fulfil instance (the budget module isn\'t enabled or the API user can\'t read it).');
  const budgets = (await query(`SELECT b.id, b.name, coalesce(b.start_date, f.start_date) AS start_date, coalesce(b.end_date, f.end_date) AS end_date
    FROM valley.budget b LEFT JOIN valley.fiscalyear f ON f.id = b.fiscalyear_id
    WHERE coalesce(b.start_date, f.start_date) <= $1 AND coalesce(b.end_date, f.end_date) >= $1 ORDER BY 3 DESC`, [today])).rows;
  if (!budgets.length) return none('No budget in Fulfil covers today. Budgets entered in Fulfil (Accounting → Budgets) show up here.');
  const cats = await accountCategories();
  const out = [];
  for (const b of budgets) {
    const end = b.end_date < today ? b.end_date : today;
    const elapsed = Math.max(0, Math.min(1, (daysBetween(b.start_date, end) + 1) / (daysBetween(b.start_date, b.end_date) + 1)));
    const net = await accountNet(b.start_date, end);
    const lines = (await query('SELECT account_id, sum(amount) AS amount FROM valley.budget_line WHERE budget_id = $1 AND account_id IS NOT NULL GROUP BY 1 HAVING coalesce(sum(amount), 0) <> 0', [b.id])).rows;
    if (!lines.length) continue; // a budget with no amounts entered yet
    const rows = lines.map((l) => {
      const a = cats.get(l.account_id) || { code: null, name: `Account #${l.account_id}`, category: 'opex' };
      const amount = Math.abs(Number(l.amount)); // budgets are entered as positive amounts in the account's natural direction
      const v = net.get(l.account_id) || { debit: 0, credit: 0 };
      const actual = natural(a.category, v.debit - v.credit);
      const plan = amount * elapsed;
      return { account_id: l.account_id, code: a.code, account: a.name, category: a.category, budget_full: money(amount), budget_to_date: money(plan), actual_to_date: money(actual), variance: money(actual - plan), variance_pct: pct(actual - plan, plan) };
    });
    const byCat = {};
    for (const x of rows) {
      const c = (byCat[x.category] = byCat[x.category] || { category: x.category, budget_to_date: 0, actual_to_date: 0 });
      c.budget_to_date += x.budget_to_date;
      c.actual_to_date += x.actual_to_date;
    }
    out.push({
      budget_id: b.id, name: b.name, start_date: b.start_date, end_date: b.end_date, through: end, elapsed_pct: Math.round(elapsed * 1000) / 10,
      by_category: Object.values(byCat).map((c) => ({ ...c, budget_to_date: money(c.budget_to_date), actual_to_date: money(c.actual_to_date), variance: money(c.actual_to_date - c.budget_to_date), variance_pct: pct(c.actual_to_date - c.budget_to_date, c.budget_to_date) })),
      lines: rows.sort((a, b) => Math.abs(b.variance) - Math.abs(a.variance)),
    });
  }
  if (!out.length) return none(`${budgets.map((b) => b.name).join(', ')} ${budgets.length === 1 ? 'has' : 'have'} no amounts entered in Fulfil yet. Budget lines entered in Fulfil (Accounting → Budgets) show up here.`);
  return { ...(await meta()), available: true, basis: 'Budget to date = the full budget × the share of the budget period elapsed. Actuals are posted journal items, in each account\'s natural direction.', budgets: out };
}

// ---------------------------------------------------------------- statements and reconciliation
// The inventory accounts and the stock on hand should be roughly the same size. A gap of more than 25% (and $25,000)
// usually means accounts that aren't stock are categorized as inventory, or stock moves that never posted to the ledger.
// The balance sheet still shows the ledger figure, but it is flagged rather than passed off as an asset value.
export function inventoryGap(stock, ledger, asOf) {
  if (ledger === null || ledger === undefined) return null;
  const diff = ledger - stock;
  if (Math.abs(diff) <= Math.max(25000, Math.abs(stock) * 0.25)) return null;
  const fmt = (v) => `${v < 0 ? '-' : ''}$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;
  return {
    ledger: money(ledger), stock: money(stock), stock_as_of: asOf, difference: money(diff),
    note: `Check the inventory accounts: the ledger shows ${fmt(ledger)} of inventory but stock on hand at cost is ${fmt(stock)} (${asOf}), a gap of ${fmt(Math.abs(diff))}. `
      + 'The balance sheet\'s inventory (and total assets) include the ledger figure, so treat them as unreliable until the accounts categorized as inventory are checked in Admin → Valley accounts. '
      + 'Note the stock figure is for all companies in Fulfil (not Valley-only), since Fulfil returns the same stock for every warehouse.',
  };
}

export async function statements({ from, to } = {}) {
  await ready();
  const r = range({ from, to });
  const today = todayET();
  const [is, bs, glToday, arSub, apSub, invSnap] = await Promise.all([
    incomeStatement(r.from, r.to),
    categoryBalances(r.to, { earnings: true }),
    r.to === today ? null : categoryBalances(today),
    query(`SELECT coalesce(sum(net_to_pay),0) AS v FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($1)) AND net_to_pay <> 0`, [CLOSED_INVOICE]),
    query(`SELECT coalesce(sum(net_to_pay),0) AS v FROM valley.v_invoice WHERE side='in' AND NOT (state = ANY($1)) AND net_to_pay <> 0`, [CLOSED_INVOICE]),
    query(`SELECT as_of, coalesce(sum(value),0) AS v FROM valley.v_inventory_company WHERE as_of = (SELECT max(as_of) FROM valley.inventory_snapshot) GROUP BY 1`),
  ]);
  const check = (name, sub, gl, note) => {
    const diff = sub - gl;
    return { check: name, subledger: money(sub), ledger: money(gl), difference: money(diff), ok: Math.abs(diff) <= Math.max(100, Math.abs(gl) * 0.01), note };
  };
  const invGl = invSnap.rows[0] ? (await categoryBalances(invSnap.rows[0].as_of)).by_category.inventory || 0 : null;
  // Open invoices are only known as of today, so the checks compare with today's ledger whatever the period.
  const gl = (glToday || bs).by_category;
  const recon = [
    check('Receivables: open customer invoices vs AR accounts (today)', Number(arSub.rows[0].v), gl.ar || 0),
    check('Payables: open supplier bills vs AP accounts (today)', Number(apSub.rows[0].v), gl.ap || 0),
  ];
  let inventoryFlag = null;
  if (invSnap.rows[0]) {
    const row = check(`Inventory: stock valued at cost (${invSnap.rows[0].as_of}, all companies in Fulfil) vs inventory accounts`, Number(invSnap.rows[0].v), invGl, 'Stock is valued at current cost price; the ledger at historical cost, so small differences are normal.');
    inventoryFlag = inventoryGap(Number(invSnap.rows[0].v), invGl, invSnap.rows[0].as_of);
    if (inventoryFlag) Object.assign(row, { ok: false, flagged: true, note: inventoryFlag.note });
    recon.push(row);
  }
  const fmt = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === 'number' ? (k.endsWith('_pct') ? (v === null ? null : Math.round(v * 10) / 10) : money(v)) : v]));
  const KEYS = ['revenue', 'cogs', 'gross_profit', 'opex', 'other_income', 'other_expense', 'net_income'];
  const tot = is.months.reduce((t, m) => { for (const k of KEYS) t[k] += m[k]; return t; }, Object.fromEntries(KEYS.map((k) => [k, 0])));
  return {
    ...(await meta()), from: r.from, to: r.to,
    income_statement: { months: is.months.map(fmt), total: { ...fmt(tot), gross_margin_pct: pct(tot.gross_profit || 0, tot.revenue || 0) } },
    balance_sheet: {
      as_of: r.to, partial: bs.partial, fiscal_year_start: bs.fiscal_year_start,
      ...Object.fromEntries(Object.entries(bs.by_category).map(([k, v]) => [k, money(v)])),
      ...(bs.no_data ? { no_data: true, note: `No balances before ${historyStart()}: the synced history starts ${backfillFrom()}.` } : {
        total_assets: money(bs.totals.total_assets),
        total_liabilities: money(bs.totals.total_liabilities),
        total_equity: money(bs.totals.total_equity),
        total_liabilities_and_equity: money(bs.totals.total_liabilities + bs.totals.total_equity),
        // Balances by construction: the unclosed prior-year line is the difference (0 once Fulfil's years are closed).
        balances: true,
      }),
      ...(bs.unclosed_note ? { unclosed_years: bs.unclosed_years, unclosed_note: bs.unclosed_note } : {}),
      ...(inventoryFlag ? { inventory_flag: inventoryFlag } : {}),
    },
    reconciliation: recon,
    mapping_guessed: is.guessed_mapping,
    ...(inventoryFlag ? { warnings: [inventoryFlag.note] } : {}),
    notes: [
      ...(is.guessed_mapping ? ['Some accounts are categorized by a guess from their type, name or number; check them in Admin → Valley accounts.'] : []),
      JOURNAL_NOTE,
      ...(bs.unclosed_note ? [bs.unclosed_note] : []),
      ...(bs.partial && !bs.no_data ? [`Balances start from zero on ${backfillFrom()} because Fulfil's balances haven't been read yet (the nightly job does this).`] : []),
    ],
  };
}

