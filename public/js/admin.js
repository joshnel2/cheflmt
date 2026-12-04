import { api, loadMe, $, esc, toast, topbar, ago } from './common.js';

const me = await loadMe();
if (me.user.role !== 'admin') location.href = '/';
topbar('admin');

async function load() {
  const { users, connectors } = await api('/api/admin/overview');
  const names = Object.fromEntries(users.map((u) => [u.id, u.name]));
  $('#users').innerHTML = `<thead><tr><th>Name</th><th>Username</th><th>Agent</th><th>Role</th><th>Valley data</th><th>Signed in yet</th><th class="num">Claude connections</th><th class="num">Agent keys</th><th>Last agent push</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td><strong>${esc(u.name)}</strong></td><td>${esc(u.id)}</td><td>${esc(u.agent_name)}</td><td><span class="chip">${esc(u.role)}</span>${u.kind === 'agent' ? ' <span class="chip">read-only agent</span>' : ''}</td>
      <td>${u.role === 'admin' ? '<span class="chip good">admin</span>' : u.kind === 'agent' ? '<span class="chip good">yes</span>' : `<button class="btn small" data-finance="${esc(u.id)}" data-on="${!!u.finance}">${u.finance ? 'Revoke' : 'Grant'}</button>`}</td>
      <td>${u.signed_in_once ? '<span class="chip good">yes</span>' : '<span class="chip warn">not yet</span>'}</td><td class="num">${u.claude_connections}</td><td class="num">${u.agent_keys}</td><td>${esc(ago(u.last_push))}</td>
      <td>${u.id === me.user.id ? '' : `<button class="btn small ${u.disabled_at ? '' : 'danger'}" data-user="${esc(u.id)}" data-disabled="${!!u.disabled_at}">${u.disabled_at ? 'Enable' : 'Disable'}</button>`}</td></tr>`).join('')}</tbody>`;
  $('#connectors').innerHTML = `<thead><tr><th>Person</th><th>Source</th><th>Scope</th><th>Status</th><th>Last push</th><th class="num">Items pushed</th></tr></thead><tbody>
    ${connectors.map((c) => `<tr><td>${esc(names[c.user_id] || c.user_id)}</td><td>${esc(c.label)} <code>${esc(c.slug)}</code></td><td>${esc(c.scope)}</td>
      <td><span class="dot ${esc(c.status)}"></span> ${esc(c.status)}${c.has_error ? ' <span class="chip bad">error</span>' : ''}</td><td>${esc(ago(c.last_push_at))}</td><td class="num">${Number(c.push_count).toLocaleString()}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No sources yet.</td></tr>'}</tbody>`;
  const { systems } = await api('/api/windows/rollout');
  $('#catalog').innerHTML = `<thead><tr><th>System</th><th>Wave</th><th>Path</th><th>People</th><th>Next step</th><th>Status</th></tr></thead><tbody>
    ${systems.map((s) => `<tr><td><strong>${esc(s.name)}</strong><br><span class="muted small">${esc(s.category)}</span></td><td>${esc(s.wave)}</td><td class="small">${esc(s.connection_path)}</td>
      <td class="small">${esc(s.people.join(', '))}</td><td class="small">${esc(s.next_step)}</td><td><span class="chip">${esc(s.status)}</span></td></tr>`).join('')}</tbody>`;
}

async function loadValley() {
  try {
    const { models, runs } = await api('/api/admin/valley/sync');
    const last = runs[0];
    $('#valley-note').textContent = last ? `Last run: ${last.job} ${ago(last.started_at)}${last.ok === false ? ' (with errors)' : ''}` : 'No runs yet.';
    $('#valley').innerHTML = `<thead><tr><th>Model</th><th>Phase</th><th class="num">Rows</th><th>Last success</th><th>Problem</th></tr></thead><tbody>
      ${models.map((m) => `<tr><td><code>${esc(m.model)}</code></td><td><span class="chip ${m.phase === 'incremental' ? 'good' : m.phase === 'unavailable' ? '' : 'warn'}">${esc(m.phase === 'unavailable' ? 'not available from Fulfil' : m.phase)}</span></td>
        <td class="num">${Number(m.rows_total).toLocaleString()}</td><td>${esc(ago(m.last_success_at))}</td>
        <td class="small">${m.phase === 'unavailable' ? `<span class="muted">Fulfil doesn't serve this model to the API; checked once a day${m.last_run_at ? `, last ${esc(ago(m.last_run_at))}` : ''}. Not a failure.</span>` : esc(m.last_error || '')}${m.invalid_fields?.length ? `<br><span class="muted">fields not on this instance: ${esc(m.invalid_fields.join(', '))}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing synced yet.</td></tr>'}</tbody>`;
  } catch (ex) {
    $('#valley-note').textContent = ex.message;
    $('#valley').innerHTML = '';
  }
}
$('#valley-resync').onclick = async () => {
  if (!confirm('Fetch all Valley history from Fulfil again? Figures stay visible meanwhile; it completes over the next few sync runs.')) return;
  $('#valley-resync').disabled = true;
  $('#valley-note').textContent = 'Starting the history reload (the first run takes up to 4 minutes)…';
  try { const r = await api('/api/admin/valley/resync', { method: 'POST' }); toast(r.skipped ? `Reload queued: ${r.skipped}` : `History reload started for ${r.reset} models${r.ok ? '' : ' (this run had errors)'}`); } catch (ex) { toast(ex.message, 'err'); }
  $('#valley-resync').disabled = false;
  loadValley();
};
$('#valley-run').onclick = async () => {
  $('#valley-run').disabled = true;
  $('#valley-note').textContent = 'Running (up to 4 minutes)…';
  try { const r = await api('/api/admin/valley/sync', { method: 'POST' }); toast(r.skipped || (r.ok ? 'Sync ran' : 'Sync ran with errors')); } catch (ex) { toast(ex.message, 'err'); }
  $('#valley-run').disabled = false;
  loadValley();
};

document.addEventListener('click', async (e) => {
  const f = e.target.closest('[data-finance]');
  if (f) {
    const on = f.dataset.on !== 'true';
    if (on && !confirm('Give this person access to all of Valley\'s data (finance, sales, inventory, purchasing, customers)?')) return;
    try { await api(`/api/admin/users/${encodeURIComponent(f.dataset.finance)}`, { method: 'PATCH', body: { finance: on } }); load(); } catch (ex) { toast(ex.message, 'err'); }
    return;
  }
  const b = e.target.closest('[data-user]');
  if (!b) return;
  const disable = b.dataset.disabled !== 'true';
  if (disable && !confirm('Disable this account? They will be signed out. Their data is kept.')) return;
  try { await api(`/api/admin/users/${encodeURIComponent(b.dataset.user)}`, { method: 'PATCH', body: { disabled: disable } }); load(); } catch (ex) { toast(ex.message, 'err'); }
});
$('#gen').onclick = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  $('#u-pass').value = btoa(String.fromCharCode(...a)).replace(/[+/=]/g, '').slice(0, 16);
};
$('#add-user').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/admin/users', { method: 'POST', body: { name: $('#u-name').value, username: $('#u-email').value, agent_name: $('#u-agent').value, timezone: $('#u-tz').value, password: $('#u-pass').value, role: $('#u-role').value, account_type: $('#u-type').value, finance: $('#u-finance').checked } });
    toast(`Created ${r.user.name}. Send them their username and password privately.`);
    e.target.reset();
    load();
  } catch (ex) { toast(ex.message, 'err'); }
});
load();
loadValley();

// ---------------------------------------------------------------- Valley account categories
const CAT_LABEL = { cash: 'Cash / bank', ar: 'Receivables', inventory: 'Inventory', asset: 'Other asset', ap: 'Payables', liability: 'Other liability', equity: 'Equity',
  revenue: 'Revenue', contra_revenue: 'Returns & discounts', cogs: 'COGS', opex: 'Operating expense', other_income: 'Other income', other_expense: 'Other expense', ignore: 'Ignore (headers)' };
let valleyAccounts = [];
let valleyCats = [];
function drawAccounts() {
  const q = ($('#acct-filter').value || '').toLowerCase();
  const rows = valleyAccounts.filter((a) => !q || `${a.code} ${a.name}`.toLowerCase().includes(q)).slice(0, 300);
  $('#valley-accounts').innerHTML = `<thead><tr><th>Code</th><th>Account</th><th>Fulfil kind</th><th>Category</th></tr></thead><tbody>
    ${rows.map((a) => `<tr><td>${esc(a.code || '')}</td><td>${esc(a.name || '')}</td><td class="muted small">${esc(a.kind || '')}</td>
      <td><select data-acct="${a.id}" aria-label="Category for ${esc(a.code || '')} ${esc(a.name || '')}">
        <option value="auto">Automatic${a.guessed ? ` (guessed: ${esc(CAT_LABEL[a.category] || a.category)})` : ''}</option>
        ${valleyCats.map((c) => `<option value="${c}" ${!a.guessed && a.category === c ? 'selected' : ''}>${esc(CAT_LABEL[c] || c)}</option>`).join('')}
      </select></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No accounts synced yet.</td></tr>'}</tbody>`;
}
async function loadAccounts() {
  try {
    const r = await api('/api/admin/valley/accounts');
    valleyAccounts = r.accounts;
    valleyCats = r.categories;
    const guessed = valleyAccounts.filter((a) => a.guessed && a.category !== 'ignore').length;
    $('#acct-note').textContent = `${valleyAccounts.length} accounts · ${guessed} guessed`;
    drawAccounts();
  } catch (ex) {
    $('#acct-note').textContent = ex.message;
  }
}
$('#acct-filter').addEventListener('input', drawAccounts);
$('#valley-accounts').addEventListener('change', async (e) => {
  const s = e.target.closest('[data-acct]');
  if (!s) return;
  try {
    await api(`/api/admin/valley/accounts/${s.dataset.acct}`, { method: 'PUT', body: { category: s.value } });
    toast('Saved');
    loadAccounts();
  } catch (ex) { toast(ex.message, 'err'); }
});
loadAccounts();
