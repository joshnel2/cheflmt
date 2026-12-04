// "Needs attention" rules for Valley: the exceptions on the Valley overview and Steve's "Needs Steve" list.
// Each finding: { severity: critical | serious | warning, area, title, detail, link }.
// Thresholds are deliberately simple and listed here so they are easy to tune.
import { query } from './db.js';
import { todayET } from './sync.js';
import { partyNames, nameOf, BOOKED_SALE, OPEN_SALE, CLOSED_INVOICE } from './queries.js';
import { forecast, margin, budget, inventoryDetail, cashNow } from './analysis.js';

export const THRESHOLDS = {
  ar_customer_over_60: 5000,     // a customer owing this much more than 60 days past due
  ar_over_90_total: 10000,       // all customers, more than 90 days past due
  shipped_not_invoiced_days: 3,  // shipped orders without an invoice after this many days
  late_receipt_days: 7,          // supplier shipments this late
  open_order_days: 14,           // confirmed orders not shipped after this many days
  gm_drop_points: 3,             // gross margin down this many points vs last month
  budget_variance_pct: 10,       // budget lines this far off (and at least…)
  budget_variance_amount: 5000,  // …this many dollars)
  slow_mover_value: 5000,        // stock with no sales in 90 days worth this much
  sync_stale_hours: 3,           // data older than this
};

const usd = (v) => `$${Math.round(Number(v)).toLocaleString('en-US')}`;
const SEV = { critical: 0, serious: 1, warning: 2 };
const CATEGORY_LABEL = { revenue: 'Revenue', contra_revenue: 'Returns and discounts', cogs: 'COGS', opex: 'Operating expenses', other_income: 'Other income', other_expense: 'Other expenses' };

async function safe(fn, out) {
  try { await fn(); } catch { out.push({ severity: 'warning', area: 'data', title: 'One check could not run', detail: 'Part of the Valley data needed for this check is missing or still syncing.', link: '/valley#overview' }); }
}

export async function exceptions({ limit = 12 } = {}) {
  const T = THRESHOLDS;
  const today = todayET();
  const out = [];

  await safe(async () => {
    const s = (await query(`SELECT max(last_success_at) AS ok, bool_or(last_error IS NOT NULL AND phase <> 'unavailable') AS err, bool_or(phase = 'backfill') AS backfill
      FROM valley.sync_state WHERE model IN ('sale','invoice','purchase','move_line','party','product')`)).rows[0];
    if (s.backfill) out.push({ severity: 'warning', area: 'data', title: 'First sync from Fulfil still running', detail: 'Figures are incomplete until it finishes.', link: '/valley#overview' });
    else if (!s.ok || Date.now() - new Date(s.ok).getTime() > T.sync_stale_hours * 3600e3) out.push({ severity: 'warning', area: 'data', title: 'Valley data is out of date', detail: s.ok ? `Last synced ${new Date(s.ok).toISOString().slice(0, 16).replace('T', ' ')} UTC.` : 'No successful sync yet.', link: '/valley#overview' });
    if (s.err) out.push({ severity: 'warning', area: 'data', title: 'The Fulfil sync is reporting errors', detail: 'An admin can see which part in Admin → Valley sync.', link: '/admin' });
  }, out);

  await safe(async () => {
    const age = `$2::date - coalesce(due_date, invoice_date)`;
    const r = await query(`SELECT party_id, sum(net_to_pay) FILTER (WHERE ${age} > 60) AS over60, sum(net_to_pay) FILTER (WHERE ${age} > 90) AS over90
      FROM valley.v_invoice WHERE side='out' AND NOT (state = ANY($1)) AND net_to_pay > 0 GROUP BY 1`, [CLOSED_INVOICE, today]);
    const big = r.rows.filter((x) => Number(x.over60) >= T.ar_customer_over_60).sort((a, b) => b.over60 - a.over60);
    const over90 = r.rows.reduce((t, x) => t + Number(x.over90 || 0), 0);
    const names = await partyNames(big.slice(0, 3).map((x) => x.party_id));
    if (big.length) out.push({ severity: 'serious', area: 'receivables', title: `${big.length} customer${big.length > 1 ? 's' : ''} more than 60 days past due`, detail: big.slice(0, 3).map((x) => `${nameOf(names, x.party_id)} ${usd(x.over60)}`).join(' · '), link: '/valley#receivables' });
    if (over90 >= T.ar_over_90_total) out.push({ severity: 'critical', area: 'receivables', title: `${usd(over90)} of receivables over 90 days past due`, detail: 'Worth a collections push or a write-off decision.', link: '/valley#receivables' });
  }, out);

  await safe(async () => {
    const r = (await query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_sale
      WHERE state = ANY($1) AND shipment_state = 'sent' AND coalesce(invoice_state,'none') = 'none' AND sale_date <= $2::date - $3::int`, [BOOKED_SALE, today, T.shipped_not_invoiced_days])).rows[0];
    if (r.n) out.push({ severity: 'serious', area: 'sales', title: `${r.n} shipped order${r.n > 1 ? 's' : ''} not invoiced`, detail: `${usd(r.v)} shipped but not billed yet.`, link: '/valley#sales' });
    const o = (await query(`SELECT count(*)::int AS n, coalesce(sum(untaxed_amount),0) AS v FROM valley.v_sale
      WHERE state = ANY($1) AND coalesce(shipment_state,'waiting') <> 'sent' AND sale_date < $2::date - $3::int`, [OPEN_SALE, today, T.open_order_days])).rows[0];
    if (o.n) out.push({ severity: 'warning', area: 'sales', title: `${o.n} order${o.n > 1 ? 's' : ''} open more than ${T.open_order_days} days without shipping`, detail: `${usd(o.v)} waiting to ship.`, link: '/valley#sales' });
  }, out);

  await safe(async () => {
    const r = (await query(`SELECT count(*)::int AS n FROM valley.shipment_in WHERE state NOT IN ('done','cancel','cancelled') AND planned_date < $1::date - $2::int`, [today, T.late_receipt_days])).rows[0];
    if (r.n) out.push({ severity: 'warning', area: 'purchasing', title: `${r.n} supplier shipment${r.n > 1 ? 's' : ''} more than ${T.late_receipt_days} days late`, detail: 'Check with the suppliers before stock runs short.', link: '/valley#purchasing' });
  }, out);

  await safe(async () => {
    const now = await cashNow(today);
    if (!now.accounts.length) return; // no cash accounts identified yet: nothing to compare against
    const cashToday = now.total;
    const ap = (await query(`SELECT coalesce(sum(net_to_pay),0) AS v FROM valley.v_invoice WHERE side='in' AND NOT (state = ANY($1)) AND net_to_pay > 0 AND coalesce(due_date, invoice_date + 30) <= $2::date + 7`, [CLOSED_INVOICE, today])).rows[0].v;
    if (Number(ap) > 0 && cashToday !== null && Number(ap) > cashToday) out.push({ severity: 'critical', area: 'payables', title: `Bills due this week (${usd(ap)}) exceed cash on hand (${usd(cashToday)})`, detail: 'Decide what to pay first.', link: '/valley#payables' });
  }, out);

  await safe(async () => {
    const f = await forecast({});
    if (f.weeks_below_zero) out.push({ severity: 'critical', area: 'cash', title: `Cash forecast goes below zero in ${f.weeks_below_zero} of the next 13 weeks`, detail: `Lowest: ${usd(f.lowest_week.closing)} in the week of ${f.lowest_week.week_start}.`, link: '/valley#cash' });
  }, out);

  await safe(async () => {
    const start = `${today.slice(0, 7)}-01`;
    if (Number(today.slice(8, 10)) < 8) return; // too early in the month to compare
    const prev = new Date(`${start}T00:00:00Z`);
    prev.setUTCMonth(prev.getUTCMonth() - 1);
    const m = await margin({ from: prev.toISOString().slice(0, 10), to: today, limit: 5 });
    const pick = (x) => (m.basis === 'ledger' ? x.ledger : x.estimate);
    const [a, b] = m.by_month.map(pick);
    if (a && b && a.gm_pct !== null && b.gm_pct !== null && a.gm_pct - b.gm_pct >= T.gm_drop_points) {
      out.push({ severity: 'serious', area: 'margin', title: `Gross margin down ${Math.round((a.gm_pct - b.gm_pct) * 10) / 10} points this month`, detail: `${b.gm_pct}% so far vs ${a.gm_pct}% last month (${m.basis === 'ledger' ? 'ledger' : 'estimated'}).`, link: '/valley#margin' });
    }
    const neg = m.thin_margin_products.filter((p) => p.gm_pct < 0);
    if (neg.length) out.push({ severity: 'warning', area: 'margin', title: `${neg.length} product${neg.length > 1 ? 's' : ''} sold below cost recently`, detail: neg.slice(0, 3).map((p) => p.sku || p.product).join(' · '), link: '/valley#margin' });
  }, out);

  await safe(async () => {
    const b = await budget({});
    if (!b.available) return;
    for (const bud of b.budgets) {
      const off = bud.by_category.filter((c) => c.variance_pct !== null && Math.abs(c.variance_pct) >= T.budget_variance_pct && Math.abs(c.variance) >= T.budget_variance_amount);
      for (const c of off.slice(0, 2)) {
        const bad = (c.category === 'revenue' && c.variance < 0) || (c.category !== 'revenue' && c.variance > 0);
        if (bad) out.push({ severity: 'warning', area: 'budget', title: `${CATEGORY_LABEL[c.category] || c.category} ${c.variance > 0 ? 'over' : 'under'} budget by ${Math.abs(c.variance_pct)}%`, detail: `${usd(c.actual_to_date)} vs ${usd(c.budget_to_date)} budgeted to date (${bud.name}).`, link: '/valley#budget' });
      }
    }
  }, out);

  await safe(async () => {
    const inv = await inventoryDetail({ limit: 5 });
    if (inv.slow_mover_value >= T.slow_mover_value) out.push({ severity: 'warning', area: 'inventory', title: `${usd(inv.slow_mover_value)} of stock hasn't sold in 90 days`, detail: inv.slow_movers.slice(0, 3).map((p) => p.sku || p.product).join(' · '), link: '/valley#inventory' });
  }, out);

  out.sort((a, b) => SEV[a.severity] - SEV[b.severity]);
  return { as_of: today, count: out.length, items: out.slice(0, limit), thresholds: THRESHOLDS };
}
