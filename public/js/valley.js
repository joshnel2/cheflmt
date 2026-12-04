// Valley Food Storage pages: ten sections behind one set of tabs and one filter row. Data comes from
// /api/valley/:section, which only answers people with finance access.
import { api, loadMe, $, esc, topbar, ago } from './common.js';
import { columns, lines, hbars, tiles, table, exceptionList, delta, fmtMoney, fmtPct, fmtNum, fmtPeriod } from './charts.js';

const SECTIONS = [
  ['overview', 'Overview'], ['receivables', 'Receivables'], ['sales', 'Sales'], ['margin', 'Margin & COGS'], ['payables', 'Payables'],
  ['cash', 'Cash & forecast'], ['inventory', 'Inventory'], ['purchasing', 'Purchasing'], ['budget', 'Budget vs actual'], ['ledger', 'Ledger'],
];
const PRESETS = [['mtd', 'This month'], ['3m', '3 months'], ['5m', '5 months'], ['12m', '12 months'], ['all', 'All history'], ['custom', 'Custom']];

// Open AR/AP quality: how much rests on the 12-month estimate, and older balances left out as unverified.
const olderSub = (x) => (x.unverified_older ? ` · ${money(x.unverified_older)} unverified older balances not counted` : '');
const basisSub = (d) => (d.estimated && d.open_amount_basis ? ` · ${money(d.open_amount_basis.estimate.amount)} estimated` : '');
const unverifiedTile = (d) => (d.unverified_older_balances ? [{
  label: 'Unverified older balances', value: money(d.unverified_older_balances.amount),
  sub: `${fmtNum(d.unverified_older_balances.invoices)} invoices over 12 months old · not in the totals, probably paid`, badge: 'unverified',
}] : []);

const me = await loadMe();
if (me.user.kind === 'agent') location.href = '/settings';
if (!me.user.finance) location.href = '/';
topbar('valley');

const store = {
  get(k) { try { return sessionStorage.getItem(`valley.${k}`); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(`valley.${k}`, v); } catch { /* private mode */ } },
};
const ui = { preset: store.get('preset') || '5m', from: store.get('from') || '', to: store.get('to') || '', other: '', history: null };

const today = () => new Date().toLocaleDateString('en-CA');
// Presets are worked out by the server (Valley's Eastern-time calendar, never before the synced history).
function rangeParams() {
  if (ui.preset === 'custom') return ui.from && ui.to ? { from: ui.from, to: ui.to } : { period: '5m' };
  return { period: PRESETS.some(([k]) => k === ui.preset) ? ui.preset : '5m' };
}
const day = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const span = (d) => `${day(d.from)} – ${day(d.to)}`;
const asOfToday = (d) => `as of today${d ? ` (${day(d)})` : ''}`;
function monthsBetween(from, to) {
  const out = [];
  let y = Number(from.slice(0, 4)); let m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (let i = 0; i < 60; i++) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    if (k > end) break;
    out.push(k);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
const byKey = (rows, key) => new Map((rows || []).map((r) => [r[key], r]));
const col = (cats, map, f) => cats.map((c) => { const r = map.get(c); return r ? f(r) : null; });
const money = (v) => fmtMoney(v);
const LABEL = { cash: 'Cash', ar: 'Receivables', inventory: 'Inventory', asset: 'Other asset', ap: 'Payables', liability: 'Other liability', equity: 'Equity', revenue: 'Revenue',
  contra_revenue: 'Returns & discounts', cogs: 'COGS', opex: 'Operating expenses', other_income: 'Other income', other_expense: 'Other expenses', ignore: 'Ignored' };
const moneyC = (v) => fmtMoney(v, { cents: true });
const panel = (inner, cls = '') => `<section class="panel ${cls}">${inner}</section>`;
const fig = (id, cls = '') => `<section class="panel ${cls}"><div id="${id}"></div></section>`;
const h2 = (t, sub) => `<h2>${esc(t)}</h2>${sub ? `<p class="muted small">${esc(sub)}</p>` : ''}`;
// Figures built on account categories carry "Estimate - account mapping not confirmed" while any account in use is
// still categorized by a guess (account_mapping in every payload). Set per load; used as chart and tile badges.
let est = null;
const EST_WHAT = {
  overview: 'Cash today, gross margin and the month-end balances depend on how Fulfil accounts are categorized.',
  receivables: 'Month-end receivables come from the ledger and depend on how accounts are categorized. Open invoices and aging come straight from Fulfil invoices.',
  payables: 'Month-end payables come from the ledger and depend on how accounts are categorized. Open bills and aging come straight from Fulfil invoices.',
  margin: 'Ledger revenue and COGS depend on how accounts are categorized.',
  cash: 'Cash today, the cash forecast and cash history depend on which accounts are treated as cash.',
  inventory: 'The ledger inventory chart depends on how accounts are categorized; stock figures come from Fulfil stock counts.',
  budget: 'Actuals by category depend on how accounts are categorized.',
  ledger: 'The income statement, balance sheet and reconciliation depend on how accounts are categorized.',
};
const estBanner = (d, s) => (est && EST_WHAT[s] ? `<div class="notice"><span class="est">${esc(est)}</span> ${esc(EST_WHAT[s])} ${esc(d.account_mapping.note || '')}</div>` : '');

// ---------------------------------------------------------------- sections
const VIEWS = {
  overview(d) {
    const h = d.headline;
    const cats = monthsBetween(d.from, d.to);
    const ms = byKey(d.monthly_sales, 'month');
    const is = byKey(d.income_statement, 'month');
    const bal = byKey(d.balances, 'month');
    const cur = h.this_period;
    const prior = h.prior_period || h.prior_month;
    const vs = `${day(prior.from)} – ${day(prior.to)}`;
    // No comparison when the earlier period reaches back before the synced history (it would look like growth).
    const cmp = (c, p, fallback) => (prior.complete === false ? `${fallback} · no comparison: history starts ${day(d.history_from)}` : delta(c, p, vs) || fallback);
    const pl = d.period_ledger || {};
    $('#view').innerHTML = `
      <h2 class="tile-head">${esc(span(d))}</h2>
      ${tiles([
        { label: 'Invoiced revenue', value: money(cur.invoiced_revenue), sub: cmp(cur.invoiced_revenue, prior.invoiced_revenue, `${fmtNum(cur.invoices)} invoices`) },
        { label: 'Orders booked', value: money(cur.orders_booked), sub: cmp(cur.orders_booked, prior.orders_booked, `${fmtNum(cur.orders)} orders`) },
        { label: 'Purchases ordered', value: money(cur.purchases_ordered), sub: cmp(cur.purchases_ordered, prior.purchases_ordered, `${fmtNum(cur.purchase_orders)} POs`) },
        { label: 'Net income (ledger)', value: money(pl.net_income), sub: pl.gross_margin_pct === null || pl.gross_margin_pct === undefined ? 'incomplete: see note below' : `gross margin ${fmtPct(pl.gross_margin_pct)} · incomplete, see note`, tone: pl.net_income < 0 ? 'bad' : '', badge: est },
      ])}
      <h2 class="tile-head">Right now <span class="muted small">(${esc(asOfToday(d.cash_today_as_of))}, not affected by the period)</span></h2>
      ${tiles([
        { label: 'Cash today', value: d.cash_accounts_found ? money(d.cash_today) : '—', sub: d.cash_accounts_found ? `${d.cash_accounts_found} bank/cash account${d.cash_accounts_found > 1 ? 's' : ''} · ${d.cash_note || 'partial (bank activity not in Fulfil)'}` : 'No cash accounts identified yet', tone: d.cash_today < 0 ? 'bad' : '', badge: 'may be stale' },
        { label: 'Receivables open', value: money(h.receivables.open_total), sub: `${money(h.receivables.over_60_days_past_due)} over 60 days past due${olderSub(h.receivables)}`, tone: h.receivables.over_60_days_past_due > 0 ? 'warn' : '', badge: h.receivables.estimated ? 'estimate' : '' },
        { label: 'Payables open', value: money(h.payables.open_total), sub: `${money(h.payables.due_within_7_days_or_overdue)} due in 7 days or overdue${olderSub(h.payables)}`, badge: h.payables.estimated ? 'estimate' : '' },
        { label: 'Inventory at cost', value: h.inventory.value === null ? '—' : money(h.inventory.value), sub: h.inventory.as_of ? `${h.inventory.scope ? `${h.inventory.scope} · ` : ''}as of ${day(h.inventory.as_of)}` : 'first snapshot tonight', badge: h.inventory.scope ? 'all companies' : '' },
        { label: 'Open orders', value: fmtNum(h.open_orders.count), sub: `${money(h.open_orders.untaxed)} not yet shipped or invoiced` },
        { label: 'Shipped, not invoiced', value: fmtNum(h.shipped_not_invoiced.count), sub: money(h.shipped_not_invoiced.untaxed), tone: h.shipped_not_invoiced.count ? 'warn' : '' },
      ])}
      <div class="vgrid">
        ${panel(`${h2('Needs attention')}${exceptionList(d.exceptions)}`, 'wide')}
        ${fig('c-sales')}${fig('c-gm')}${fig('c-bal')}${fig('c-inv')}
      </div>
      <p class="muted small">${esc(d.journal_note || '')}</p>`;
    columns($('#c-sales'), { title: 'Sales by month', categories: cats, series: [
      { name: 'Orders booked', slot: 1, values: col(cats, ms, (r) => r.orders_booked) },
      { name: 'Invoiced revenue', slot: 2, values: col(cats, ms, (r) => r.invoiced_revenue) }], note: 'Before tax; credit notes subtracted.' });
    lines($('#c-gm'), { title: 'Gross margin (ledger)', badge: est, categories: cats, series: [{ name: 'Gross margin', slot: 1, values: col(cats, is, (r) => r.gross_margin_pct) }],
      format: (v) => `${v}%`, tipFormat: fmtPct, note: d.mapping_guessed ? 'Some accounts are categorized by a guess; an admin can confirm them in Admin → Valley accounts.' : 'Revenue net of returns and discounts, less COGS accounts.' });
    lines($('#c-bal'), { title: 'Month-end balances', badge: est, categories: cats, series: [
      { name: 'Cash', slot: 1, values: col(cats, bal, (r) => r.cash) },
      { name: 'Receivables', slot: 2, values: col(cats, bal, (r) => r.ar) },
      { name: 'Payables', slot: 3, values: col(cats, bal, (r) => r.ap) }] });
    const inv = d.inventory_trend || [];
    lines($('#c-inv'), { title: 'Inventory at cost (nightly)', categories: inv.map((x) => x.as_of), series: [{ name: 'Inventory', slot: 1, values: inv.map((x) => x.value) }], zero: false });
  },

  receivables(d) {
    const a = d.aging;
    const cats = monthsBetween(d.from, d.to);
    const me_ = byKey(d.month_end, 'month');
    const pastDue = a.d1_30 + a.d31_60 + a.d61_90 + a.d90_plus;
    const pr = d.period || {};
    $('#view').innerHTML = `
      ${d.open_amount_note ? `<div class="notice">${esc(d.open_amount_note)}</div>` : ''}
      <h2 class="tile-head">${esc(span(d))}</h2>
      ${tiles([
        { label: 'Invoiced in period', value: money(pr.invoiced), sub: `${fmtNum(pr.invoices)} invoices${pr.credited ? ` · ${money(pr.credited)} credited` : ''}` },
        { label: 'Still open from period', value: money(pr.still_open), sub: `${money(pr.settled)} paid or credited since`, tone: pr.still_open > 0 ? 'warn' : '' },
        { label: 'DSO (period sales)', value: pr.dso_days === null || pr.dso_days === undefined ? '—' : `${pr.dso_days} days`, sub: 'open AR today ÷ average daily invoicing in the period' },
      ])}
      <h2 class="tile-head">Open today <span class="muted small">(${esc(asOfToday(d.as_of))}, not affected by the period)</span></h2>
      ${tiles([
        { label: 'Open receivables', value: money(a.total), sub: `${fmtNum(d.open_invoices)} open invoices${basisSub(d)}`, badge: d.estimated ? 'estimate' : '' },
        { label: 'Past due', value: money(pastDue), sub: a.total ? `${((pastDue / a.total) * 100).toFixed(0)}% of open` : '', tone: pastDue > 0 ? 'warn' : '' },
        { label: 'Over 90 days', value: money(a.d90_plus), tone: a.d90_plus > 0 ? 'bad' : '' },
        { label: 'Coming due', value: money(d.due_next_7_days), sub: `next 7 days · ${money(d.due_in_8_to_14_days)} in 8–14 days` },
        ...unverifiedTile(d),
      ])}
      <div class="vgrid">${fig('c-aging')}${fig('c-ar')}${fig('c-inv-m')}
        ${panel(`${h2('Customers owing the most', 'As of today.')}${table(d.largest_customers, [
          { key: 'name', label: 'Customer' }, { key: 'open', label: 'Open', num: true, fmt: moneyC }, { key: 'past_due', label: 'Past due', num: true, fmt: moneyC },
          { key: 'oldest_due_date', label: 'Oldest due' }, { key: 'invoices', label: 'Invoices', num: true }])}`, 'wide')}
        ${panel(`${h2('Collections list', 'Past-due invoices, oldest first.')}${table(d.collections, [
          { key: 'number', label: 'Invoice' }, { key: 'customer', label: 'Customer' }, { key: 'due_date', label: 'Due', fmt: (v, r) => v || `${r.invoice_date} (inv.)` },
          { key: 'days_past_due', label: 'Days late', num: true }, { key: 'open', label: 'Open', num: true, fmt: moneyC }], 'No past-due invoices.')}`, 'wide')}
        ${panel(`${h2('Shipped, not invoiced', 'Orders that left the warehouse without a customer invoice yet.')}${table(d.shipped_not_invoiced, [
          { key: 'number', label: 'Order' }, { key: 'customer', label: 'Customer' }, { key: 'sale_date', label: 'Order date' },
          { key: 'days_since_order', label: 'Days', num: true }, { key: 'untaxed', label: 'Amount', num: true, fmt: moneyC }], 'None — everything shipped has been invoiced.')}`, 'wide')}
      </div>
      <p class="muted small">${esc(d.basis || '')}</p>`;
    const pm = byKey(pr.by_month, 'month');
    columns($('#c-inv-m'), { title: 'Invoiced by month, and what is still open', categories: cats, series: [
      { name: 'Invoiced (net of credits)', slot: 1, values: col(cats, pm, (r) => r.net) }, { name: 'Still open', slot: 2, values: col(cats, pm, (r) => r.still_open) }], note: 'Tax included; credit notes subtract.' });
    hbars($('#c-aging'), { title: 'Aging (as of today)', rows: [
      { label: 'Current', value: a.current }, { label: '1–30 days', value: a.d1_30 }, { label: '31–60 days', value: a.d31_60 },
      { label: '61–90 days', value: a.d61_90 }, { label: 'Over 90 days', value: a.d90_plus }] });
    lines($('#c-ar'), { title: 'Receivables at month end (ledger)', badge: est, categories: cats, series: [{ name: 'Receivables', slot: 1, values: col(cats, me_, (r) => r.ar) }] });
  },

  sales(d) {
    const cats = monthsBetween(d.from, d.to);
    const ms = byKey(d.by_month, 'month');
    const oo = d.open_orders;
    $('#view').innerHTML = `
      ${tiles([
        { label: 'Invoiced revenue', value: money(d.totals.invoiced_revenue), sub: span(d) },
        { label: 'Orders booked', value: money(d.totals.orders_booked), sub: 'confirmed, processing or done' },
        { label: 'Open orders (today)', value: fmtNum(oo.open_orders), sub: `${money(oo.untaxed_total)}${oo.oldest_order_date ? ` · oldest ${oo.oldest_order_date}` : ''} · not affected by the period` },
        { label: 'Shipped, not invoiced (today)', value: fmtNum(d.shipped_not_invoiced.length), sub: 'not affected by the period', tone: d.shipped_not_invoiced.length ? 'warn' : '' },
      ])}
      <div class="vgrid">${fig('c-month')}${fig('c-week')}${fig('c-cust')}
        ${panel(`${h2('Top products')}${table(d.by_product, [
          { key: (r) => r.sku || '—', label: 'SKU' }, { key: (r) => r.product || 'Non-product lines', label: 'Product' },
          { key: 'invoiced_qty', label: 'Qty invoiced', num: true, fmt: fmtNum }, { key: 'invoiced_revenue', label: 'Invoiced', num: true, fmt: money }, { key: 'orders_booked', label: 'Booked', num: true, fmt: money }])}`)}
        ${d.by_channel.length ? panel(`${h2('By sales channel', 'Orders booked.')}${table(d.by_channel, [{ key: 'channel', label: 'Channel' }, { key: 'order_count', label: 'Orders', num: true }, { key: 'orders_booked', label: 'Booked', num: true, fmt: money }])}`) : ''}
        ${panel(`${h2('Largest open orders')}${table(oo.largest, [
          { key: 'number', label: 'Order' }, { key: 'customer', label: 'Customer' }, { key: 'sale_date', label: 'Ordered' }, { key: 'days_open', label: 'Days open', num: true },
          { key: 'shipment_state', label: 'Shipping' }, { key: 'untaxed', label: 'Amount', num: true, fmt: moneyC }], 'No open orders.')}`, 'wide')}
        ${panel(`${h2('Open orders by shipment state')}${table(oo.by_shipment_state, [{ key: 'shipment_state', label: 'State' }, { key: 'count', label: 'Orders', num: true }, { key: 'untaxed', label: 'Amount', num: true, fmt: money }])}`)}
        ${panel(`${h2('Shipped, not invoiced')}${table(d.shipped_not_invoiced, [{ key: 'number', label: 'Order' }, { key: 'customer', label: 'Customer' }, { key: 'days_since_order', label: 'Days', num: true }, { key: 'untaxed', label: 'Amount', num: true, fmt: moneyC }], 'None.')}`)}
      </div>
      <p class="muted small">${esc(d.definitions || '')}</p>`;
    columns($('#c-month'), { title: 'By month', categories: cats, series: [
      { name: 'Orders booked', slot: 1, values: col(cats, ms, (r) => r.orders_booked) },
      { name: 'Invoiced revenue', slot: 2, values: col(cats, ms, (r) => r.invoiced_revenue) }] });
    lines($('#c-week'), { title: 'Invoiced revenue by week', categories: d.by_week.map((r) => r.week), series: [{ name: 'Invoiced revenue', slot: 1, values: d.by_week.map((r) => r.invoiced_revenue) }] });
    hbars($('#c-cust'), { title: 'Top customers (invoiced)', rows: d.by_customer.slice(0, 10).map((r) => ({ label: r.customer, value: r.invoiced_revenue, sub: `${money(r.orders_booked)} booked` })) });
  },

  margin(d) {
    const cats = monthsBetween(d.from, d.to);
    const bm = byKey(d.by_month, 'month');
    const t = d.basis === 'ledger' ? d.totals.ledger : d.totals.estimate;
    const pick = (r) => (d.basis === 'ledger' ? r.ledger : r.estimate);
    const mb = d.basis === 'ledger' ? est : null;
    const prodCols = [{ key: (r) => r.sku || '—', label: 'SKU' }, { key: 'product', label: 'Product' }, { key: 'revenue', label: 'Revenue', num: true, fmt: money },
      { key: 'est_cogs', label: 'Est. COGS', num: true, fmt: money }, { key: 'gm_pct', label: 'GM %', num: true, fmt: (v, r) => `${fmtPct(v)}${r.cost_missing ? ' *' : ''}` }];
    $('#view').innerHTML = `
      ${d.basis === 'estimate' ? '<div class="notice">No COGS postings found in the ledger, so margin is estimated from the cost Fulfil recorded on shipments (product cost when none). Map the COGS accounts in Admin → Valley accounts if they exist.</div>' : ''}
      ${tiles([
        { label: 'Revenue', value: money(t.revenue), sub: d.basis === 'ledger' ? 'ledger, net of returns and discounts' : 'invoiced', badge: mb },
        { label: 'COGS', value: money(t.cogs), sub: d.basis === 'ledger' ? 'COGS accounts' : 'estimated', badge: mb },
        { label: 'Gross profit', value: money(t.gross_profit), badge: mb },
        { label: 'Gross margin', value: fmtPct(t.gm_pct), tone: t.gm_pct !== null && t.gm_pct < 20 ? 'warn' : '', badge: mb },
      ])}
      <div class="vgrid">${fig('c-rc')}${fig('c-gm')}
        ${panel(`${h2('Top products by revenue', 'Estimated per product: invoiced revenue less quantity × shipment cost.')}${table(d.top_products, prodCols)}<p class="muted small">* no cost recorded for this product</p>`, 'wide')}
        ${panel(`${h2('Thinnest margins', 'Products under 15% (at least $100 sold).')}${table(d.thin_margin_products, prodCols, 'No products under 15%.')}`)}
        ${panel(`${h2('Customers')}${table(d.top_customers, [{ key: 'customer', label: 'Customer' }, { key: 'revenue', label: 'Revenue', num: true, fmt: money }, { key: 'gm_pct', label: 'Est. GM %', num: true, fmt: fmtPct }])}`)}
      </div>
      <p class="muted small">${esc(d.definitions)}</p>`;
    columns($('#c-rc'), { title: `Revenue and COGS (${d.basis})`, badge: mb, categories: cats, series: [
      { name: 'Revenue', slot: 1, values: col(cats, bm, (r) => pick(r)?.revenue ?? null) },
      { name: 'COGS', slot: 2, values: col(cats, bm, (r) => pick(r)?.cogs ?? null) }] });
    const gmSeries = [{ name: 'Estimate', slot: 2, values: col(cats, bm, (r) => r.estimate?.gm_pct ?? null) }];
    if (d.totals.ledger) gmSeries.unshift({ name: 'Ledger', slot: 1, values: col(cats, bm, (r) => r.ledger?.gm_pct ?? null) });
    lines($('#c-gm'), { title: 'Gross margin %', badge: d.totals.ledger ? est : null, categories: cats, series: gmSeries, format: (v) => `${v}%`, tipFormat: fmtPct });
  },

  payables(d) {
    const a = d.aging;
    const s = d.schedule;
    const cats = monthsBetween(d.from, d.to);
    const me_ = byKey(d.month_end, 'month');
    const pr = d.period || {};
    $('#view').innerHTML = `
      ${d.open_amount_note ? `<div class="notice">${esc(d.open_amount_note)}</div>` : ''}
      <h2 class="tile-head">${esc(span(d))}</h2>
      ${tiles([
        { label: 'Billed in period', value: money(pr.invoiced), sub: `${fmtNum(pr.invoices)} supplier bills${pr.credited ? ` · ${money(pr.credited)} credited` : ''}` },
        { label: 'Still unpaid from period', value: money(pr.still_open), sub: `${money(pr.settled)} paid or credited since` },
      ])}
      <h2 class="tile-head">Open today <span class="muted small">(${esc(asOfToday(d.as_of))}, not affected by the period)</span></h2>
      ${tiles([
        { label: 'Open payables', value: money(a.total), sub: `${fmtNum(d.open_invoices)} open bills${basisSub(d)}`, badge: d.estimated ? 'estimate' : '' },
        { label: 'Overdue', value: money(s.overdue), sub: `${fmtNum(s.overdue_bills)} bills`, tone: s.overdue > 0 ? 'bad' : '' },
        { label: 'Due next 7 days', value: money(d.due_next_7_days) },
        { label: 'Due in 8–14 days', value: money(d.due_in_8_to_14_days) },
        ...unverifiedTile(d),
      ])}
      <div class="vgrid">${fig('c-sched')}${fig('c-aging')}
        ${panel(`${h2('Overdue bills')}${table(s.overdue_list, [{ key: 'number', label: 'Bill' }, { key: 'supplier', label: 'Supplier' }, { key: 'due_date', label: 'Due' },
          { key: 'days_overdue', label: 'Days', num: true }, { key: 'open', label: 'Open', num: true, fmt: moneyC }], 'No overdue bills.')}`, 'wide')}
        ${panel(`${h2('Suppliers owed the most', 'As of today.')}${table(d.largest_suppliers, [{ key: 'name', label: 'Supplier' }, { key: 'open', label: 'Open', num: true, fmt: moneyC },
          { key: 'past_due', label: 'Past due', num: true, fmt: moneyC }, { key: 'oldest_due_date', label: 'Oldest due' }])}`)}
        ${fig('c-ap')}
      </div>`;
    columns($('#c-sched'), { title: 'Bills coming due by week', categories: s.weeks.map((w) => w.week_start), series: [{ name: 'Due', slot: 1, values: s.weeks.map((w) => w.due) }],
      note: `${money(s.overdue)} already overdue · ${money(s.after_8_weeks)} due after 8 weeks.` });
    hbars($('#c-aging'), { title: 'Aging (as of today)', rows: [{ label: 'Current', value: a.current }, { label: '1–30 days', value: a.d1_30 }, { label: '31–60 days', value: a.d31_60 }, { label: '61–90 days', value: a.d61_90 }, { label: 'Over 90 days', value: a.d90_plus }] });
    lines($('#c-ap'), { title: 'Payables at month end (ledger)', badge: est, categories: cats, series: [{ name: 'Payables', slot: 1, values: col(cats, me_, (r) => r.ap) }] });
  },

  cash(d) {
    const f = d.forecast;
    const cats = monthsBetween(d.from, d.to);
    const me_ = byKey(d.month_end, 'month');
    const pc = d.period || {};
    $('#view').innerHTML = `
      ${d.journal_note ? `<div class="notice"><strong>Cash figures are incomplete.</strong> ${esc(d.journal_note)}${d.journals_in_period && d.journals_in_period.length ? ` Journals with entries in this period: ${esc(d.journals_in_period.map((j) => `${j.journal} (${j.entries})`).join(', '))}.` : ''}</div>` : ''}
      ${d.accounts_note ? `<div class="notice">${esc(d.accounts_note)}</div>` : ''}
      <h2 class="tile-head">${esc(span(d))} <span class="muted small">(from Fulfil's journal: partial)</span></h2>
      ${tiles([
        { label: 'Cash at start', value: pc.opening === null ? 'no data' : money(pc.opening), sub: pc.opening_note || `end of ${day(pc.opening_as_of)}`, badge: est },
        { label: 'Cash in', value: money(pc.cash_in), sub: 'posted to cash accounts', badge: est },
        { label: 'Cash out', value: money(pc.cash_out), sub: 'posted to cash accounts', badge: est },
        { label: 'Cash at end', value: money(pc.closing), sub: pc.net_change === null ? 'no opening balance to compare' : `${pc.net_change >= 0 ? '+' : ''}${money(pc.net_change)} over the period`, tone: pc.closing < 0 ? 'bad' : '', badge: est },
      ])}
      <h2 class="tile-head">Today and ahead <span class="muted small">(${esc(asOfToday(d.cash_today_as_of))}, not affected by the period)</span></h2>
      ${tiles([
        { label: 'Cash today', value: money(d.cash_today), sub: `${d.accounts.length} account${d.accounts.length === 1 ? '' : 's'} · ${d.cash_note || ''}`, tone: d.cash_today < 0 ? 'bad' : '', badge: 'may be stale' },
        { label: 'Lowest week ahead', value: money(f.lowest_week?.closing), sub: f.lowest_week ? `week of ${fmtPeriod(f.lowest_week.week_start)}` : '', tone: f.lowest_week?.closing < 0 ? 'bad' : '', badge: est },
        { label: 'Weeks below zero', value: String(f.weeks_below_zero), sub: 'of the next 13', tone: f.weeks_below_zero ? 'bad' : 'good', badge: est },
        { label: 'Cash in 13 weeks', value: money(f.weeks.at(-1)?.closing), badge: est },
      ])}
      <div class="vgrid">${fig('c-fc', 'wide')}${fig('c-flow', 'wide')}
        ${panel(`${h2('Forecast assumptions')}<ul class="perm-list small">${f.assumptions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`)}
        ${panel(`${h2('Cash accounts')}${est ? `<span class="est">${esc(est)}</span>` : ''}${table(d.accounts, [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account', fmt: (v, r) => `${v}${r.guessed ? ' (guessed)' : ''}` }, { key: 'balance', label: 'Balance', num: true, fmt: moneyC }], 'No cash accounts identified. An admin can mark them in Admin → Valley accounts.')}`)}
        ${fig('c-hist')}${fig('c-me')}
        ${panel(`${h2('Forecast by week')}${est ? `<span class="est">${esc(est)}</span>` : ''}${table(f.weeks, [{ key: 'week_start', label: 'Week of' }, { key: 'opening', label: 'Opening', num: true, fmt: money },
          { key: 'inflow_receivables', label: 'Receivables', num: true, fmt: money }, { key: 'inflow_open_orders', label: 'Open orders', num: true, fmt: money },
          { key: 'outflow_payables', label: 'Bills', num: true, fmt: money }, { key: 'outflow_purchase_orders', label: 'Open POs', num: true, fmt: money },
          { key: 'outflow_other', label: 'Other', num: true, fmt: money }, { key: 'closing', label: 'Closing', num: true, fmt: money }])}`, 'wide')}
      </div>`;
    lines($('#c-fc'), { title: '13-week cash forecast (closing balance)', badge: est, categories: f.weeks.map((w) => w.week_start), series: [{ name: 'Closing cash', slot: 1, values: f.weeks.map((w) => w.closing) }],
      note: `Starts from ${money(f.starting_cash)} today. Other weekly spending: ${money(f.other_weekly)} (suggested ${money(f.other_weekly_suggested)}); change it in the filter row.` });
    columns($('#c-flow'), { title: 'Forecast cash in and out by week', categories: f.weeks.map((w) => w.week_start), series: [
      { name: 'Cash in', slot: 1, values: f.weeks.map((w) => w.inflow_total) }, { name: 'Cash out', slot: 2, values: f.weeks.map((w) => w.outflow_total) }] });
    columns($('#c-hist'), { title: `Cash in and out by week, ${span(d)}`, note: 'Journal entries on cash accounts only; bank activity outside Fulfil is missing.', badge: est, categories: d.weekly_movement.map((w) => w.week_start), series: [
      { name: 'Cash in', slot: 1, values: d.weekly_movement.map((w) => w.cash_in) }, { name: 'Cash out', slot: 2, values: d.weekly_movement.map((w) => w.cash_out) }] });
    lines($('#c-me'), { title: 'Cash at month end', badge: est, categories: cats, series: [{ name: 'Cash', slot: 1, values: col(cats, me_, (r) => r.cash) }] });
  },

  inventory(d) {
    const x = d.detail;
    const cats = monthsBetween(d.from, d.to);
    const gl = byKey(x.ledger_month_end, 'month');
    // Fulfil may return company-wide stock for every warehouse; then only the company total (counted once) is shown.
    const perWh = !d.per_warehouse || d.per_warehouse.per_warehouse_available !== false;
    if (!d.snapshot_date) {
      $('#view').innerHTML = `<div class="notice">${esc('No inventory snapshot yet. It is taken nightly from Fulfil, so the first one appears after tonight\'s run.')}</div><div class="vgrid">${fig('c-gl')}</div>`;
    } else {
      $('#view').innerHTML = `
        ${d.stock_scope_note ? `<div class="notice">${esc(d.stock_scope_note)}</div>` : ''}
        ${tiles([
          { label: 'Inventory at cost', value: money(d.total_value), sub: `${d.stock_scope || 'Company total'} · as of ${d.snapshot_date}${perWh ? '' : ' · counted once'}`, badge: d.stock_scope ? 'all companies' : '' },
          { label: 'Turns (annualized)', value: x.turns_annualized === null ? '—' : `${x.turns_annualized}×`, sub: `COGS last 90 days (${x.cogs_basis})` },
          { label: 'Days on hand', value: x.days_on_hand === null ? '—' : `${x.days_on_hand}` },
          { label: 'No sales in 90 days', value: money(x.slow_mover_value), tone: x.slow_mover_value > 0 ? 'warn' : '' },
        ])}
        <div class="vgrid">${perWh ? fig('c-wh') : panel(`${h2('By warehouse')}<p class="na">${esc(d.per_warehouse.note || 'Per-warehouse stock not available.')}</p>`)}${fig('c-trend')}
          ${panel(`${h2('Top products by value')}${table(d.top_products_by_value, [{ key: 'sku', label: 'SKU' }, { key: 'product', label: 'Product' }, { key: 'on_hand', label: 'On hand', num: true, fmt: fmtNum },
            { key: 'unit_cost', label: 'Unit cost', num: true, fmt: moneyC }, { key: 'value', label: 'Value', num: true, fmt: money }, { key: 'sold_last_30_days', label: 'Sold 30d', num: true, fmt: fmtNum },
            { key: 'days_of_supply', label: 'Days supply', num: true, fmt: (v) => (v === null ? '—' : v) }])}`, 'wide')}
          ${panel(`${h2('Slow movers', 'In stock with no invoiced sales in 90 days.')}${table(x.slow_movers, [{ key: 'sku', label: 'SKU' }, { key: 'product', label: 'Product' }, { key: 'on_hand', label: 'On hand', num: true, fmt: fmtNum },
            { key: 'value', label: 'Value', num: true, fmt: money }, { key: 'last_sold', label: 'Last sold', fmt: (v) => v || 'not since history start' }], 'None.')}`)}
          ${fig('c-gl')}
        </div>
        <p class="muted small">${esc(d.basis || '')}</p>`;
      if (perWh) hbars($('#c-wh'), { title: 'By warehouse', rows: d.by_warehouse.map((w) => ({ label: w.warehouse || 'Unnamed', value: w.value, sub: `${w.skus} SKUs` })) });
      lines($('#c-trend'), { title: 'Inventory at cost (nightly)', categories: x.snapshot_trend.map((r) => r.as_of), series: [{ name: 'Inventory', slot: 1, values: x.snapshot_trend.map((r) => r.value) }], zero: false });
    }
    lines($('#c-gl'), { title: 'Inventory accounts at month end (ledger)', badge: est, categories: cats, series: [{ name: 'Ledger inventory', slot: 1, values: col(cats, gl, (r) => r.inventory) }] });
  },

  purchasing(d) {
    const cats = monthsBetween(d.from, d.to);
    const pm = byKey(d.purchase_orders_by_month, 'month');
    const p = d.period || {};
    $('#view').innerHTML = `
      <h2 class="tile-head">${esc(span(d))}</h2>
      ${tiles([
        { label: 'Purchases ordered', value: money(p.ordered_untaxed), sub: `${fmtNum(p.purchase_orders)} purchase orders, before tax` },
        { label: 'Supplier bills', value: money(p.billed_total), sub: `${fmtNum(p.supplier_bills)} bills, tax included` },
        { label: 'Shipments received', value: fmtNum(p.received_shipments) },
      ])}
      <h2 class="tile-head">Open today <span class="muted small">(${esc(asOfToday(d.open_purchase_orders.as_of))}, not affected by the period)</span></h2>
      ${tiles([
        { label: 'Open purchase orders', value: fmtNum(d.open_purchase_orders.count), sub: money(d.open_purchase_orders.untaxed) },
        { label: 'Late supplier shipments', value: fmtNum(d.late_receipts.length), tone: d.late_receipts.length ? 'warn' : '' },
      ])}
      <div class="vgrid">${fig('c-po')}${fig('c-sup')}
        ${panel(`${h2('Late supplier shipments', 'As of today.')}${table(d.late_receipts, [{ key: 'number', label: 'Shipment' }, { key: 'supplier', label: 'Supplier' }, { key: 'planned_date', label: 'Planned' }, { key: 'days_late', label: 'Days late', num: true }, { key: 'state', label: 'State' }], 'None late.')}`)}
        ${panel(`${h2('Purchase price changes', 'First vs latest unit price in the period (products bought at least twice).')}${table(d.price_changes, [{ key: 'sku', label: 'SKU' }, { key: 'product', label: 'Product' },
          { key: 'first_price', label: 'First', num: true, fmt: moneyC }, { key: 'last_price', label: 'Latest', num: true, fmt: moneyC }, { key: 'change_pct', label: 'Change', num: true, fmt: (v) => `${v > 0 ? '+' : ''}${fmtPct(v)}` }], 'No price changes.')}`)}
        ${panel(`${h2('Receipts by month')}${table(d.receipts_by_month, [{ key: 'month', label: 'Month', fmt: fmtPeriod }, { key: 'received_shipments', label: 'Shipments received', num: true }], 'No receipts.')}`)}
      </div>`;
    columns($('#c-po'), { title: 'Purchase orders by month', categories: cats, series: [{ name: 'Ordered', slot: 1, values: col(cats, pm, (r) => r.untaxed) }] });
    hbars($('#c-sup'), { title: 'Top suppliers', rows: d.top_suppliers.slice(0, 10).map((r) => ({ label: r.supplier, value: r.untaxed, sub: `${r.purchase_orders} POs` })) });
  },

  budget(d) {
    if (!d.available) {
      $('#view').innerHTML = panel(`<div class="empty-state"><strong>${esc(d.empty_state || 'No budget entered in Fulfil yet')}</strong>
        <p>${esc(d.note || '')}</p><p class="small">Once a budget is entered in Fulfil, budget vs actual by category and account appears here after the next sync.</p></div>`);
      return;
    }
    $('#view').innerHTML = d.budgets.map((b, i) => `
      <div class="vgrid">
        ${panel(`${h2(b.name, `${b.start_date} – ${b.end_date} · ${b.elapsed_pct}% of the period elapsed (through ${b.through})`)}
          ${table(b.by_category, [{ key: 'category', label: 'Category', fmt: (v) => LABEL[v] || v }, { key: 'budget_to_date', label: 'Budget to date', num: true, fmt: money },
            { key: 'actual_to_date', label: 'Actual', num: true, fmt: money }, { key: 'variance', label: 'Variance', num: true, fmt: money }, { key: 'variance_pct', label: '%', num: true, fmt: fmtPct }])}`)}
        ${fig(`c-b${i}`)}
        ${panel(`${h2('By account', 'Largest variances first.')}${table(b.lines.slice(0, 40), [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account' }, { key: 'budget_full', label: 'Full budget', num: true, fmt: money },
          { key: 'budget_to_date', label: 'To date', num: true, fmt: money }, { key: 'actual_to_date', label: 'Actual', num: true, fmt: money }, { key: 'variance', label: 'Variance', num: true, fmt: money }])}`, 'wide')}
      </div>`).join('') + `<p class="muted small">${esc(d.basis)}</p>`;
    d.budgets.forEach((b, i) => {
      const cats = b.by_category.map((c) => LABEL[c.category] || c.category);
      columns($(`#c-b${i}`), { title: 'Budget vs actual to date', badge: est, categories: cats, series: [
        { name: 'Budget to date', slot: 1, values: b.by_category.map((c) => c.budget_to_date) }, { name: 'Actual', slot: 2, values: b.by_category.map((c) => c.actual_to_date) }] });
    });
  },

  ledger(d) {
    const is = d.income_statement;
    const rows = [['revenue', 'Revenue'], ['cogs', 'COGS'], ['gross_profit', 'Gross profit'], ['gross_margin_pct', 'Gross margin %'], ['opex', 'Operating expenses'], ['other_income', 'Other income'], ['other_expense', 'Other expenses'], ['net_income', 'Net income']];
    const fmt = (k, v) => (k.endsWith('_pct') ? fmtPct(v) : money(v));
    const bs = d.balance_sheet;
    const cats = is.months.map((m) => m.month);
    $('#view').innerHTML = `
      ${(d.warnings || []).map((n) => `<div class="notice bad">▲ ${esc(n)}</div>`).join('')}
      ${d.notes.map((n) => `<div class="notice">${esc(n)}</div>`).join('')}
      <div class="vgrid">
        ${panel(`${h2('Income statement')}${est ? `<span class="est">${esc(est)}</span>` : ''}<div class="table-wrap"><table class="data"><thead><tr><th></th>${is.months.map((m) => `<th class="num">${esc(fmtPeriod(m.month))}</th>`).join('')}<th class="num">Total</th></tr></thead>
          <tbody>${rows.map(([k, l]) => `<tr><td>${['gross_profit', 'net_income'].includes(k) ? `<strong>${esc(l)}</strong>` : esc(l)}</td>${is.months.map((m) => `<td class="num">${esc(fmt(k, m[k]))}</td>`).join('')}<td class="num">${esc(fmt(k, is.total[k]))}</td></tr>`).join('')}</tbody></table></div>`, 'wide')}
        ${fig('c-ni')}
        ${panel(`${h2('Balance sheet', `As of ${day(bs.as_of)} (end of the period)${bs.partial ? ' · partial: opening balances not loaded yet' : ''}`)}${est ? `<span class="est">${esc(est)}</span>` : ''}${table(
          [['cash', 'Cash'], ['ar', 'Receivables'], ['inventory', bs.inventory_flag ? `Inventory ▲ flagged: stock on hand is ${money(bs.inventory_flag.stock)}` : 'Inventory'], ['asset', 'Other assets'], ['ap', 'Payables'], ['liability', 'Other liabilities'], ['equity', 'Equity (booked)'],
            ['current_year_earnings', `Current-year earnings (since ${day(bs.fiscal_year_start)})`],
            ['prior_year_earnings_unclosed', 'Prior-year earnings not closed to retained earnings (from Fulfil)'], ['total_equity', 'Total equity'],
            ['total_assets', 'Total assets'], ['total_liabilities_and_equity', 'Total liabilities and equity']]
            .filter(([k]) => bs[k] !== undefined && bs[k] !== null && !(k === 'prior_year_earnings_unclosed' && !bs[k])).map(([k, l]) => ({ l, v: bs[k] })),
          [{ key: 'l', label: 'Category', fmt: (v) => v }, { key: 'v', label: 'Balance', num: true, fmt: money }])}`)}
        ${panel(`${h2('Reconciliation checks', 'Open invoices vs the general ledger, as of today.')}${est ? `<span class="est">${esc(est)}</span>` : ''}${table(d.reconciliation, [{ key: 'check', label: 'Check' }, { key: 'subledger', label: 'Sub-ledger', num: true, fmt: money },
          { key: 'ledger', label: 'Ledger', num: true, fmt: money }, { key: 'difference', label: 'Difference', num: true, fmt: money },
          { key: 'ok', label: 'Status', html: (r) => (r.flagged ? '<span class="chip bad">▲ Check accounts</span>' : r.ok ? '<span class="chip good">✓ Agrees</span>' : '<span class="chip warn">▲ Differs</span>') }])}`, 'wide')}
        ${panel(`${h2('Account activity', 'Posted journal items in the period.')}${table(d.accounts, [{ key: 'code', label: 'Code' }, { key: 'account', label: 'Account' },
          { key: 'category', label: 'Category', fmt: (v, r) => `${LABEL[v] || v || '—'}${r.category_guessed ? ' (guessed)' : ''}` }, { key: 'debit', label: 'Debit', num: true, fmt: moneyC }, { key: 'credit', label: 'Credit', num: true, fmt: moneyC }])}`, 'wide')}
      </div>`;
    columns($('#c-ni'), { title: 'Net income by month', badge: est, categories: cats, series: [{ name: 'Net income', slot: 1, values: is.months.map((m) => m.net_income) }] });
  },
};

// ---------------------------------------------------------------- chrome: tabs, filters, loading
const current = () => { const h = location.hash.slice(1); return SECTIONS.some(([k]) => k === h) ? h : 'overview'; };

function renderTabs() {
  $('#tabs').innerHTML = SECTIONS.map(([k, l]) => `<a href="#${k}" class="${k === current() ? 'on' : ''}" ${k === current() ? 'aria-current="page"' : ''}>${esc(l)}</a>`).join('');
}

function renderFilters() {
  const s = current();
  const noDates = s === 'budget';
  $('#filters').innerHTML = `
    ${noDates ? '<span class="muted small">Budgets cover their own period.</span>' : `<div class="seg" role="group" aria-label="Period">${PRESETS.map(([k, l]) => `<button type="button" data-preset="${k}" aria-pressed="${ui.preset === k}">${esc(l)}</button>`).join('')}</div>
    ${ui.preset === 'custom' ? `<div class="field"><label for="f-from">From</label><input type="date" id="f-from" value="${esc(ui.from)}"></div><div class="field"><label for="f-to">To</label><input type="date" id="f-to" value="${esc(ui.to || today())}"></div><button class="btn small" id="f-apply">Apply</button>` : ''}`}
    ${s === 'cash' ? `<div class="field"><label for="f-other">Other weekly spending ($)</label><input type="number" min="0" step="100" id="f-other" placeholder="suggested" value="${esc(ui.other)}"></div><button class="btn small" id="f-other-apply">Update forecast</button>` : ''}`;
}

$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-preset]');
  if (b) {
    ui.preset = b.dataset.preset;
    store.set('preset', ui.preset);
    renderFilters();
    if (ui.preset !== 'custom') load();
    return;
  }
  if (e.target.id === 'f-apply') {
    ui.from = $('#f-from').value; ui.to = $('#f-to').value;
    if (!ui.from || !ui.to) return;
    store.set('from', ui.from); store.set('to', ui.to);
    load();
  }
  if (e.target.id === 'f-other-apply') { ui.other = $('#f-other').value; load(); }
});

let seq = 0;
async function load() {
  const s = current();
  const my = ++seq;
  renderTabs();
  $('#view').innerHTML = '<div class="panel"><div class="skeleton w85"></div><div class="skeleton w70"></div><div class="skeleton w85"></div></div>';
  const p = new URLSearchParams(rangeParams());
  if (s === 'cash' && ui.other !== '') p.set('other_weekly', ui.other);
  try {
    const d = await api(`/api/valley/${s}?${p}`);
    if (my !== seq) return;
    ui.history = d.history_from;
    $('#freshness').textContent = `From Fulfil · synced ${ago(d.data_synced_at)} · history from ${d.history_from}`;
    est = d.account_mapping && d.account_mapping.estimate ? d.account_mapping.label : null;
    const showEst = s !== 'margin' || d.basis === 'ledger' || (d.totals && d.totals.ledger);
    $('#notices').innerHTML = `${d.note ? `<div class="notice">${esc(d.note)}</div>` : ''}${showEst && !(s === 'budget' && !d.available) ? estBanner(d, s) : ''}`;
    document.title = `${SECTIONS.find(([k]) => k === s)[1]} · Valley`;
    VIEWS[s](d);
  } catch (e) {
    if (my !== seq) return;
    $('#view').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
}

window.addEventListener('hashchange', () => { renderFilters(); load(); });
renderFilters();
load();
