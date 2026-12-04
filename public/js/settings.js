import { api, loadMe, $, $$, esc, toast, topbar, ago } from './common.js';

const me = await loadMe();
topbar('settings');
const u = me.user;
$$('.agent-name').forEach((e) => (e.textContent = u.agent_name));
$('#mcp-url').textContent = `${location.origin}/mcp`;
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  await navigator.clipboard.writeText($(b.dataset.copy).textContent);
  toast('Copied');
});

// ---------------- profile
const zones = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'Europe/London', 'Europe/Paris', 'Asia/Jerusalem', 'Asia/Tokyo', 'Australia/Sydney'];
if (!zones.includes(u.timezone)) zones.unshift(u.timezone);
$('#p-tz').innerHTML = zones.map((z) => `<option ${z === u.timezone ? 'selected' : ''}>${esc(z)}</option>`).join('');
$('#p-name').value = u.name;
$('#p-agent').value = u.agent_name;
$('#p-accounts').value = ((u.settings && u.settings.key_accounts) || []).join(', ');
$('#profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/profile', { method: 'PUT', body: { name: $('#p-name').value, agent_name: $('#p-agent').value, timezone: $('#p-tz').value, key_accounts: $('#p-accounts').value.split(',') } });
    toast('Profile saved');
    $$('.agent-name').forEach((x) => (x.textContent = $('#p-agent').value));
  } catch (ex) { toast(ex.message, 'err'); }
});

// ---------------- sources, keys, tokens
function secretBox(host, label, value, extra = '') {
  $(host).innerHTML = `<div class="secret"><span class="small"><strong>${esc(label)}</strong> (copy it now; it won't be shown again)</span></div>
    <div class="secret"><code id="${host.slice(1)}-val">${esc(value)}</code><button class="btn small" data-copy="#${host.slice(1)}-val">Copy</button></div>${extra}`;
}

let conn;
async function loadSources() {
  conn = await api('/api/connectors');
  $('#connectors').innerHTML = conn.connectors.length ? conn.connectors.map((c) => `<li><span class="dot ${esc(c.status)}" title="${esc(c.status)}"></span>
    <div class="main"><span class="title">${esc(c.label)}</span><div class="meta"><code>${esc(c.slug)}</code> <span class="chip ${c.scope}">${c.scope === 'personal' ? 'Personal' : 'Work'}</span>
    ${c.status === 'waiting' ? '<span class="chip warn">waiting for first push</span>' : `<span>${Number(c.items).toLocaleString()} items</span> · <span>last push ${esc(ago(c.last_push_at))}</span>`}${c.last_error ? ` <span class="chip bad" title="${esc(c.last_error)}">error</span>` : ''}</div></div>
    <button class="btn small ghost" data-pause="${c.id}" data-paused="${c.status === 'paused'}">${c.status === 'paused' ? 'Resume' : 'Pause'}</button></li>`).join('')
    : '<li class="muted">No sources yet. Add your first one below.</li>';
  $('#k-sources').innerHTML = conn.connectors.map((c) => `<label><input type="checkbox" value="${c.id}"> ${esc(c.label)} <code class="small">${esc(c.slug)}</code></label>`).join('') || '<span class="muted small">Add a source first.</span>';
  const names = Object.fromEntries(conn.connectors.map((c) => [c.slug, c.label]));
  $('#keys').innerHTML = conn.keys.map((k) => `<li><div class="main"><span class="title">${esc(k.name)}</span>
    <div class="meta"><code>${esc(k.prefix)}…</code> <span>${(k.connectors || []).map((s) => esc(names[s] || s)).join(', ')}</span> · <span>used ${esc(ago(k.last_used_at))}</span>
    ${k.revoked_at ? '<span class="chip bad">revoked</span>' : ''}</div></div>
    ${k.revoked_at ? '' : `<button class="btn small danger" data-revoke-key="${k.id}">Revoke</button>`}</li>`).join('');
  $('#tokens').innerHTML = conn.tokens.map((t) => `<li><div class="main"><span class="title">${esc(t.name || (t.kind === 'oauth' ? 'Claude connector' : 'Token'))}</span>
    <div class="meta"><span class="chip">${t.kind === 'oauth' ? 'Claude app' : 'Personal token'}</span> <span>created ${esc(ago(t.created_at))}</span> · <span>used ${esc(ago(t.last_used_at))}</span></div></div>
    <button class="btn small danger" data-revoke-token="${t.id}">Disconnect</button></li>`).join('');
  // "start from" picker: personal sources + company catalog
  const have = new Set(conn.connectors.map((c) => c.slug));
  const opts = [
    '<option value="">Custom…</option>',
    '<optgroup label="Personal &amp; communication">', ...conn.suggestions.map((s, i) => (have.has(s.slug) ? `<option value="s${i}" disabled>${esc(s.label)} (added)</option>` : `<option value="s${i}">${esc(s.label)}</option>`)), '</optgroup>',
    '<optgroup label="Company systems (integration plan)">', ...conn.catalog.map((s, i) => `<option value="c${i}">${esc(s.name)} · ${esc(s.connection_path)}</option>`), '</optgroup>',
  ];
  $('#c-pick').innerHTML = opts.join('');
}
$('#c-pick').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!v) return;
  const src = v[0] === 's' ? conn.suggestions[+v.slice(1)] : null;
  const cat = v[0] === 'c' ? conn.catalog[+v.slice(1)] : null;
  $('#c-label').value = src ? src.label : cat.name;
  $('#c-slug').value = src ? src.slug : cat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  $('#c-scope').value = src ? src.scope : 'work';
});
$('#connector-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = $('#c-pick').value;
  const system = v[0] === 'c' ? conn.catalog[+v.slice(1)].name : v[0] === 's' ? conn.suggestions[+v.slice(1)].system : null;
  try {
    await api('/api/connectors', { method: 'POST', body: { label: $('#c-label').value, slug: $('#c-slug').value, scope: $('#c-scope').value, system } });
    toast('Source added'); e.target.reset(); loadSources();
  } catch (ex) { toast(ex.message, 'err'); }
});
$('#key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const ids = $$('#k-sources input:checked').map((i) => Number(i.value));
  try {
    const k = await api('/api/agent-keys', { method: 'POST', body: { name: $('#k-name').value, connector_ids: ids } });
    secretBox('#new-key', `Agent key for ${k.name}`, k.key, `<p class="small muted">The agent sends it as <code>Authorization: Bearer ${esc(k.prefix)}…</code> to <code>${esc(location.origin)}/api/agent/items</code>. See the README for the payload.</p>`);
    e.target.reset(); loadSources();
  } catch (ex) { toast(ex.message, 'err'); }
});
$('#token-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const t = await api('/api/mcp-tokens', { method: 'POST', body: { name: $('#token-name').value } });
    const cmd = `claude mcp add --transport http ${u.agent_name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'fred'} ${location.origin}/mcp --header "Authorization: Bearer ${t.token}"`;
    secretBox('#new-token', 'Personal token', t.token, `<p class="small muted">Claude Code:</p><div class="secret"><code id="cc-cmd">${esc(cmd)}</code><button class="btn small" data-copy="#cc-cmd">Copy</button></div>`);
    e.target.reset(); loadSources();
  } catch (ex) { toast(ex.message, 'err'); }
});
document.addEventListener('click', async (e) => {
  const p = e.target.closest('[data-pause]');
  const k = e.target.closest('[data-revoke-key]');
  const t = e.target.closest('[data-revoke-token]');
  try {
    if (p) { await api(`/api/connectors/${p.dataset.pause}`, { method: 'PATCH', body: { paused: p.dataset.paused !== 'true' } }); loadSources(); }
    if (k && confirm('Revoke this agent key? The agent will stop being able to push data.')) { await api(`/api/agent-keys/${k.dataset.revokeKey}`, { method: 'DELETE' }); toast('Key revoked'); loadSources(); }
    if (t && confirm('Disconnect this Claude client?')) { await api(`/api/mcp-tokens/${t.dataset.revokeToken}`, { method: 'DELETE' }); toast('Disconnected'); loadSources(); }
  } catch (ex) { toast(ex.message, 'err'); }
});

// ---------------- approval rules
const RULES = [
  ['archive_contacts', 'Archive inactive contacts'], ['merge_contacts', 'Merge duplicate contacts'],
  ['accept_event', 'Accept calendar invites'], ['decline_event', 'Decline calendar invites'], ['create_event', 'Create calendar events'],
  ['reply_email', 'Send email replies'], ['send_email', 'Send new emails'],
];
const auto = new Set((u.settings && u.settings.auto_approve) || []);
$('#auto').innerHTML = RULES.map(([v, l]) => `<label><input type="checkbox" value="${v}" ${auto.has(v) ? 'checked' : ''}> Don't ask: ${esc(l)}</label>`).join('');
$('#rules-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const list = $$('#auto input:checked').map((i) => i.value);
  if (list.some((x) => /email/.test(x)) && !confirm('Email will be sent without asking you first. Are you sure?')) return;
  try { await api('/api/profile', { method: 'PUT', body: { auto_approve: list } }); toast('Rules saved'); } catch (ex) { toast(ex.message, 'err'); }
});

// ---------------- usage + activity
(async () => {
  const { routines } = await api('/api/routines');
  $('#routine-list').innerHTML = routines.map((r) => `<div class="approval"><div class="row gap wrap"><span class="what">${esc(r.title)}</span><span class="chip">${esc(r.when)}</span></div>
    <div class="detail" id="rt-${esc(r.id)}">${esc(r.prompt)}</div>
    <div class="actions"><button class="btn small" data-copy="#rt-${esc(r.id)}">Copy prompt</button></div></div>`).join('');
  const { usage } = await api('/api/usage');
  $('#usage-table').innerHTML = usage.length ? `<table class="data"><thead><tr><th>Who</th><th>What</th><th class="num">Times</th></tr></thead><tbody>
    ${usage.map((r) => `<tr><td>${r.actor_type === 'mcp' ? 'Claude' : 'Agents'}</td><td>${esc(r.action.replace(/_/g, ' '))}</td><td class="num">${r.n}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">Nothing yet.</p>';
  const { activity } = await api('/api/activity');
  $('#log').innerHTML = activity.map((a) => `<li><div class="main"><span class="title">${esc(a.action.replace(/_/g, ' '))}</span>
    <div class="meta"><span class="chip">${esc(a.actor_type)}</span> <span>${esc(ago(a.created_at))}</span> <span class="muted">${esc(Object.entries(a.detail || {}).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ').slice(0, 160))}</span></div></div></li>`).join('') || '<li class="muted">Nothing yet.</li>';
})();

// ---------------- password
$('#pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/password', { method: 'POST', body: { current: $('#pw-cur').value, next: $('#pw-new').value } }); toast('Password changed'); e.target.reset(); }
  catch (ex) { toast(ex.message, 'err'); }
});

loadSources();
