// What each Valley dashboard page shows, assembled from the queries and analysis functions. Reached only through
// /api/valley/:section after a sign-in and finance-permission check (src/router.js).
import { HttpError } from '../http.js';
import * as q from './queries.js';
import * as a from './analysis.js';
import { incomeStatement, monthEndSeries } from './ledger.js';
import { exceptions } from './exceptions.js';
import { todayET, backfillFrom } from './sync.js';

export const SECTIONS = ['overview', 'receivables', 'sales', 'margin', 'payables', 'cash', 'inventory', 'purchasing', 'budget', 'ledger'];

const ymd = /^\d{4}-\d{2}-\d{2}$/;
const monthsBackFrom = (d, n) => { const t = new Date(Date.parse(`${d.slice(0, 7)}-01T00:00:00Z`)); t.setUTCMonth(t.getUTCMonth() - n); return t.toISOString().slice(0, 10); };
// The page's period: a preset (worked out here, on Valley's Eastern-time calendar) or explicit from/to. Never before
// the start of the synced history, so "All history" and long custom ranges line up with the data that exists.
export const PERIODS = ['mtd', '3m', '5m', '12m', 'all'];
export function params(p = {}) {
  const today = todayET();
  const out = {};
  if (PERIODS.includes(p.period)) {
    out.from = { mtd: monthsBackFrom(today, 0), '3m': monthsBackFrom(today, 2), '5m': monthsBackFrom(today, 4), '12m': monthsBackFrom(today, 11), all: backfillFrom() }[p.period];
    out.to = today;
  } else {
    if (p.from && ymd.test(p.from)) out.from = p.from;
    if (p.to && ymd.test(p.to)) out.to = p.to;
  }
  if (out.from && out.from < backfillFrom()) out.from = backfillFrom();
  if (out.to && out.from && out.to < out.from) out.to = out.from;
  return out;
}

// Month-end balances of the balance-sheet lines that the pages trend (cash, AR, AP, inventory).
async function balanceTrend(r, categories) {
  const series = await monthEndSeries(categories, a.monthsIn(r.from, r.to));
  return series.map((x) => ({ month: x.month, as_of: x.as_of, partial: x.partial, ...(x.no_data ? { no_data: true } : {}), ...Object.fromEntries(categories.map((c) => [c, q.money(x[c])])) }));
}

async function monthlySales(r) {
  return (await q.sales({ ...r, group_by: 'month' })).rows;
}

const BUILD = {
  async overview(r) {
    const [head, months, is, bal, ex, inv] = await Promise.all([
      q.overview(r), monthlySales(r), incomeStatement(r.from, r.to), balanceTrend(r, ['cash', 'ar', 'ap', 'inventory']), exceptions({ limit: 12 }), a.inventoryDetail({ ...r, limit: 5 }),
    ]);
    const cashToday = await a.cashNow(todayET());
    const t = is.months.reduce((x, m) => ({ revenue: x.revenue + m.revenue, gross_profit: x.gross_profit + m.gross_profit, net_income: x.net_income + m.net_income }), { revenue: 0, gross_profit: 0, net_income: 0 });
    return {
      headline: head,
      period_ledger: { revenue: q.money(t.revenue), gross_profit: q.money(t.gross_profit), gross_margin_pct: t.revenue ? Math.round((t.gross_profit / t.revenue) * 1000) / 10 : null, net_income: q.money(t.net_income) },
      journal_note: a.JOURNAL_NOTE,
      cash_today: q.money(cashToday.total), cash_today_as_of: cashToday.as_of, cash_accounts_found: cashToday.accounts.length, cash_note: a.CASH_STALE_NOTE,
      monthly_sales: months,
      income_statement: is.months.map((m) => ({ month: m.month, revenue: q.money(m.revenue), gross_profit: q.money(m.gross_profit), gross_margin_pct: m.gross_margin_pct === null ? null : Math.round(m.gross_margin_pct * 10) / 10, net_income: q.money(m.net_income) })),
      balances: bal,
      inventory_trend: inv.snapshot_trend,
      exceptions: ex,
      mapping_guessed: is.guessed_mapping,
    };
  },
  async receivables(r) {
    const [ar, late, bal, sni] = await Promise.all([q.receivables({ limit: 15, ...r }), a.collections({ limit: 25 }), balanceTrend(r, ['ar']), a.shippedNotInvoiced({ limit: 15 })]);
    return { ...ar, collections: late, month_end: bal.map((x) => ({ month: x.month, ar: x.ar, partial: x.partial, ...(x.no_data ? { no_data: true } : {}) })), shipped_not_invoiced: sni };
  },
  async sales(r) {
    const [months, weeks, cust, prod, chan, open, sni] = await Promise.all([
      monthlySales(r), q.sales({ ...r, group_by: 'week' }), q.sales({ ...r, group_by: 'customer', limit: 12 }), q.sales({ ...r, group_by: 'product', limit: 12 }),
      q.sales({ ...r, group_by: 'channel', limit: 10 }), q.openOrders({ limit: 15 }), a.shippedNotInvoiced({ limit: 15 }),
    ]);
    return { totals: cust.totals, definitions: cust.definitions, by_month: months, by_week: weeks.rows, by_customer: cust.rows, by_product: prod.rows, by_channel: chan.rows, open_orders: open, shipped_not_invoiced: sni };
  },
  margin: (r) => a.margin({ ...r, limit: 12 }),
  async payables(r) {
    const [ap, sched, bal] = await Promise.all([q.payables({ limit: 15, ...r }), a.payablesSchedule(), balanceTrend(r, ['ap'])]);
    return { ...ap, schedule: sched, month_end: bal.map((x) => ({ month: x.month, ap: x.ap, partial: x.partial, ...(x.no_data ? { no_data: true } : {}) })) };
  },
  cash: (r, p) => a.cash({ ...r, other_weekly: p.other_weekly }),
  async inventory(r) {
    const [inv, detail] = await Promise.all([q.inventory({ limit: 20 }), a.inventoryDetail({ ...r, limit: 15 })]);
    return { ...inv, detail };
  },
  async purchasing(r) {
    const [pur, prices] = await Promise.all([q.purchasing({ ...r, limit: 15 }), a.priceChanges({ ...r, limit: 15 })]);
    return { ...pur, price_changes: prices };
  },
  budget: () => a.budget({}),
  async ledger(r) {
    const [st, gl] = await Promise.all([a.statements(r), q.ledger({ ...r, group_by: 'account' })]);
    return { ...st, accounts: gl.rows, totals_by_category: gl.totals_by_category };
  },
};

export async function page(section, p = {}) {
  if (!SECTIONS.includes(section)) throw new HttpError(404, 'Not found.');
  await q.ready();
  const r = q.range(params(p));
  const body = await BUILD[section](r, p);
  return { ...(await q.meta()), section, from: r.from, to: r.to, ...body };
}

// ---------------------------------------------------------------- Steve's dashboard: the Valley part
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Valley customers whose names match the key-account names (normalized "contains"), with recent figures.
// Key accounts are Chef LMT customers whose books are in QuickBooks; this only shows what Valley sold them, if anything.
export async function keyAccountMatches(names, r) {
  const out = {};
  for (const name of names) {
    const n = norm(name);
    if (n.length < 3) continue;
    const found = await q.customers({ query: name.replace(/[’']/g, '').split(/\s+/)[0], ...r, limit: 50 });
    const hit = (found.customers || []).find((c) => norm(c.name).includes(n)) || (found.customers || []).find((c) => n.includes(norm(c.name)) && norm(c.name).length >= 4);
    if (hit) out[name] = { customer_id: hit.customer_id, valley_name: hit.name, invoiced_revenue: hit.invoiced_revenue, orders_booked: hit.orders_booked, open_receivable: hit.open_receivable, last_order_date: hit.last_order_date };
  }
  return out;
}

export async function valleySummary({ keyAccounts = [] } = {}) {
  await q.ready();
  const r = q.range({});
  const [head, months, is, fc, ex, matches, ar] = await Promise.all([
    q.overview({}), monthlySales(r), incomeStatement(r.from, r.to), a.forecast({}), exceptions({ limit: 10 }), keyAccountMatches(keyAccounts, r), q.receivables({ limit: 5 }),
  ]);
  const isBy = new Map(is.months.map((m) => [m.month, m]));
  return {
    ...(await q.meta()), from: r.from, to: r.to,
    headline: {
      month: head.month,
      invoiced_revenue: head.this_period.invoiced_revenue, invoiced_revenue_prior: head.prior_month.invoiced_revenue,
      orders_booked: head.this_period.orders_booked, orders_booked_prior: head.prior_month.orders_booked,
      cash_today: fc.starting_cash, cash_accounts_found: fc.cash_accounts,
      receivables: head.receivables.open_total, receivables_over_60: head.receivables.over_60_days_past_due, dso_days: ar.dso_days,
      payables: head.payables.open_total, payables_due_7: head.payables.due_within_7_days_or_overdue,
      inventory: head.inventory.value,
    },
    cash_outlook: { weeks: fc.weeks.slice(0, 13).map((w) => ({ week_start: w.week_start, inflow: w.inflow_total, outflow: w.outflow_total, closing: w.closing })), lowest_week: fc.lowest_week, weeks_below_zero: fc.weeks_below_zero },
    months: months.map((m) => {
      const L = isBy.get(m.month);
      return { month: m.month, orders_booked: m.orders_booked, invoiced_revenue: m.invoiced_revenue, gross_margin_pct: L && L.gross_margin_pct !== null ? Math.round(L.gross_margin_pct * 10) / 10 : null, net_income: L ? q.money(L.net_income) : null };
    }),
    exceptions: ex,
    key_account_matches: matches,
  };
}
