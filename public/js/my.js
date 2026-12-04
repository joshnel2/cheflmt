// "My dashboard": headline numbers, key-account cards, what needs the person, the cash outlook and a summary of
// Valley's recent months. The Valley parts appear only for people with finance access (the server decides).
import { api, loadMe, $, esc, topbar, ago, fmtWhen } from './common.js';
import { columns, lines, tiles, table, exceptionList, delta, fmtMoney, fmtPct, fmtPeriod } from './charts.js';

const me = await loadMe();
if (me.user.kind === 'agent') location.href = '/settings';
topbar('my');

const money = (v) => fmtMoney(v);
const clean = (s) => String(s || '').replace(/\[\[|\]\]/g, '');
// Month to date is compared with the whole prior month, and the label says so.
const prevMonthName = (m) => { const d = new Date(`${m}-15T00:00:00`); d.setMonth(d.getMonth() - 1); return `all of ${d.toLocaleString('en-US', { month: 'short' })}`; };

function accountCard(a, match) {
  const valley = match ? `
    <div class="muted small">Valley customer: <strong>${esc(match.valley_name)}</strong> (last 5 months)</div>
    <div class="figs"><div>Invoiced<b>${esc(money(match.invoiced_revenue))}</b></div><div>Booked<b>${esc(money(match.orders_booked))}</b></div>
      <div>Owes Valley<b>${esc(money(match.open_receivable))}</b></div><div>Last order<b>${esc(match.last_order_date || '—')}</b></div></div>
    <a class="small" href="/valley#sales">Valley sales →</a>` : '';
  return `<article class="acct-card">
    <div class="row gap"><h3>${esc(a.name)}</h3>${a.status ? `<span class="chip">${esc(a.status)}</span>` : ''}</div>
    ${a.note ? `<p class="small">${esc(a.note)}</p><div class="muted small">Updated ${esc(ago(a.updated_at))}${a.source ? ` · ${esc(a.source)}` : ''}</div>` : '<p class="muted small">No account notes yet. Notes and updates your agent pushes for this account appear here.</p>'}
    ${a.mentions && a.mentions.length ? `<div class="muted small">Recent mentions</div><ul class="mentions">${a.mentions.map((m) => `<li>${m.type === 'item' ? `<a href="#" data-item="${esc(m.id)}">${esc(m.title || 'Untitled')}</a>` : esc(m.title || '')} <span class="muted">· ${esc(fmtWhen(m.at) || '')}</span><br><span class="muted">${esc(clean(m.snippet))}</span></li>`).join('')}</ul>` : ''}
    ${valley}
    <p class="muted small">Account financials are in QuickBooks (Chef LMT), not in the portal yet.</p>
  </article>`;
}

async function load() {
  let d;
  try {
    d = await api('/api/my');
  } catch (e) {
    $('#view').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  $('#hello').textContent = `${d.user.name.split(' ')[0]}'s dashboard`;
  const g = d.glance;
  const v = d.valley;
  const h = v?.headline;
  // Ledger-based Valley figures (cash, margin, net income) are labelled while account categories are still guessed.
  const est = v?.account_mapping?.estimate ? v.account_mapping.label : null;
  const estChip = est ? `<span class="est">${esc(est)}</span>` : '';
  const head = [
    { label: 'Next meeting', value: g.next_meeting ? g.next_meeting.title : 'None scheduled', sub: g.next_meeting ? fmtWhen(g.next_meeting.starts_at) : `${g.events_today} events today` },
    { label: 'Priority unread', value: String(g.priority_unread), tone: g.priority_unread ? 'warn' : '' },
    { label: 'Reminders due', value: String(g.reminders_due), tone: g.reminders_due ? 'warn' : '' },
    { label: 'Approvals waiting', value: String(g.approvals_pending) },
  ];
  if (h) {
    head.push(
      { label: `Valley revenue (${fmtPeriod(h.month)})`, value: money(h.invoiced_revenue), sub: delta(h.invoiced_revenue, h.invoiced_revenue_prior, prevMonthName(h.month)) },
      { label: 'Valley cash today', value: h.cash_accounts_found ? money(h.cash_today) : '—', sub: h.cash_accounts_found ? 'Bank activity not available from Fulfil, so balance may be stale' : 'no cash accounts identified yet', tone: h.cash_today < 0 ? 'bad' : '', badge: est },
      { label: 'Valley receivables', value: money(h.receivables), sub: `${money(h.receivables_over_60)} over 60 days${h.dso_days !== null ? ` · DSO ${h.dso_days}` : ''}`, tone: h.receivables_over_60 > 0 ? 'warn' : '' },
      { label: 'Valley bills due (7 days)', value: money(h.payables_due_7), sub: `${money(h.payables)} open` },
    );
  }
  const matches = v?.key_account_matches || {};
  $('#freshness').textContent = v ? `Valley data from Fulfil · synced ${ago(v.data_synced_at)}` : '';
  $('#notices').innerHTML = [d.valley_error ? `<div class="notice">Valley figures aren't available right now: ${esc(d.valley_error)}</div>` : '', v?.note ? `<div class="notice">${esc(v.note)}</div>` : ''].join('');
  $('#view').innerHTML = `
    ${tiles(head)}
    <div class="section-head"><h2>Key accounts</h2></div>
    <div class="acct-cards">${d.key_accounts.map((a) => accountCard(a, matches[a.name])).join('') || '<p class="muted">No key accounts set. Add them in Settings.</p>'}</div>
    ${v ? `
    <div class="vgrid mt12">
      <section class="panel"><h2>Needs ${esc(d.user.name.split(' ')[0])}</h2><p class="muted small">Valley items that need a decision or a nudge.</p>${exceptionList(v.exceptions)}</section>
      <section class="panel"><div id="c-cash"></div><p class="small"><a href="/valley#cash">Full forecast and assumptions →</a></p></section>
      <section class="panel"><div id="c-months"></div></section>
      <section class="panel"><h2>Valley, last 5 months</h2>${est ? `<p class="small">${estChip} applies to GM % and net income (from the ledger).</p>` : ''}${table(v.months, [
        { key: 'month', label: 'Month', fmt: fmtPeriod }, { key: 'orders_booked', label: 'Booked', num: true, fmt: money }, { key: 'invoiced_revenue', label: 'Invoiced', num: true, fmt: money },
        { key: 'gross_margin_pct', label: 'GM %', num: true, fmt: fmtPct }, { key: 'net_income', label: 'Net income', num: true, fmt: money }], 'No activity yet.')}
        <p class="small"><a href="/valley">All Valley pages →</a></p></section>
    </div>` : ''}`;
  if (v) {
    const w = v.cash_outlook.weeks;
    lines($('#c-cash'), { title: 'Cash outlook, next 13 weeks', badge: est, categories: w.map((x) => x.week_start), series: [{ name: 'Closing cash', slot: 1, values: w.map((x) => x.closing) }],
      note: v.cash_outlook.lowest_week ? `Lowest: ${money(v.cash_outlook.lowest_week.closing)} in the week of ${fmtPeriod(v.cash_outlook.lowest_week.week_start)}.` : '' });
    columns($('#c-months'), { title: 'Valley sales by month', categories: v.months.map((m) => m.month), series: [
      { name: 'Orders booked', slot: 1, values: v.months.map((m) => m.orders_booked) }, { name: 'Invoiced revenue', slot: 2, values: v.months.map((m) => m.invoiced_revenue) }] });
  }
}

load();
