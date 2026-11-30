import { api, loadMe, $, esc, toast, topbar, ago } from './common.js';

const me = await loadMe();
if (me.user.role !== 'admin') location.href = '/';
topbar('admin');

async function load() {
  const { users, connectors, jobs } = await api('/api/admin/overview');
  const names = Object.fromEntries(users.map((u) => [u.id, u.name]));
  $('#users').innerHTML = `<thead><tr><th>Name</th><th>Email</th><th>Agent</th><th>Role</th><th>Last sign-in</th><th>Claude last used</th><th class="num">Claude actions</th><th class="num">Agent pushes</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td><strong>${esc(u.name)}</strong></td><td>${esc(u.email)}</td><td>${esc(u.agent_name)}</td><td><span class="chip">${esc(u.role)}</span></td>
      <td>${esc(ago(u.last_login))}</td><td>${esc(ago(u.last_claude))}</td><td class="num">${u.claude_calls_30d}</td><td class="num">${u.agent_pushes_30d}</td>
      <td>${u.id === me.user.id ? '' : `<button class="btn small ${u.disabled_at ? '' : 'danger'}" data-user="${u.id}" data-disabled="${!!u.disabled_at}">${u.disabled_at ? 'Enable' : 'Disable'}</button>`}</td></tr>`).join('')}</tbody>`;
  $('#connectors').innerHTML = `<thead><tr><th>Person</th><th>Source</th><th>Scope</th><th>Status</th><th>Last push</th><th class="num">Items pushed</th></tr></thead><tbody>
    ${connectors.map((c) => `<tr><td>${esc(names[c.user_id] || c.user_id)}</td><td>${esc(c.label)} <code>${esc(c.slug)}</code></td><td>${esc(c.scope)}</td>
      <td><span class="dot ${esc(c.status)}"></span> ${esc(c.status)}${c.has_error ? ' <span class="chip bad">error</span>' : ''}</td><td>${esc(ago(c.last_push_at))}</td><td class="num">${Number(c.push_count).toLocaleString()}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No sources yet.</td></tr>'}</tbody>`;
  const who = { mcp: 'Claude', agent: 'Agents', system: 'Scheduled job' };
  $('#jobs').innerHTML = `<thead><tr><th>Who</th><th>What</th><th class="num">Times</th></tr></thead><tbody>
    ${jobs.map((j) => `<tr><td>${esc(who[j.actor_type] || j.actor_type)}</td><td>${esc(j.action.replace(/_/g, ' '))}</td><td class="num">${j.n}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nothing yet.</td></tr>'}</tbody>`;
  const { systems } = await api('/api/windows/rollout');
  const statuses = ['Not started', 'In progress', 'Live', 'Done', 'Blocked'];
  $('#catalog').innerHTML = `<thead><tr><th>System</th><th>Wave</th><th>Path</th><th>People</th><th>Next step</th><th>Status</th></tr></thead><tbody>
    ${systems.map((s) => `<tr><td><strong>${esc(s.name)}</strong><br><span class="muted small">${esc(s.category)}</span></td><td>${esc(s.wave)}</td><td class="small">${esc(s.connection_path)}</td>
      <td class="small">${esc(s.people.join(', '))}</td><td class="small">${esc(s.next_step)}</td>
      <td><select data-sys="${s.id}" aria-label="Status for ${esc(s.name)}">${statuses.map((x) => `<option ${x === s.status ? 'selected' : ''}>${x}</option>`).join('')}</select></td></tr>`).join('')}</tbody>`;
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-user]');
  if (!b) return;
  const disable = b.dataset.disabled !== 'true';
  if (disable && !confirm('Disable this account? They will be signed out. Their data is kept.')) return;
  try { await api(`/api/admin/users/${b.dataset.user}`, { method: 'PATCH', body: { disabled: disable } }); load(); } catch (ex) { toast(ex.message, 'err'); }
});
document.addEventListener('change', async (e) => {
  const s = e.target.closest('[data-sys]');
  if (!s) return;
  try { await api(`/api/admin/catalog/${s.dataset.sys}`, { method: 'PATCH', body: { status: s.value } }); toast('Status updated'); } catch (ex) { toast(ex.message, 'err'); }
});
$('#gen').onclick = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  $('#u-pass').value = btoa(String.fromCharCode(...a)).replace(/[+/=]/g, '').slice(0, 16);
};
$('#add-user').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/admin/users', { method: 'POST', body: { name: $('#u-name').value, email: $('#u-email').value, agent_name: $('#u-agent').value, timezone: $('#u-tz').value, password: $('#u-pass').value, role: $('#u-role').value } });
    toast(`Created ${r.user.name}`);
    e.target.reset();
    load();
  } catch (ex) { toast(ex.message, 'err'); }
});
load();
