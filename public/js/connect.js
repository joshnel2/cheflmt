// Connect a source: link accounts once; secrets go to the server encrypted and never come back to this page.
import { api, loadMe, $, esc, toast, topbar, ago } from './common.js';

const me = await loadMe();
if (me.user.kind === 'agent') { location.replace('/'); throw new Error('agent'); }
topbar('connect');
document.querySelectorAll('.agent-name').forEach((e) => (e.textContent = me.user.agent_name));

const day = (t) => (t ? new Date(t).toLocaleDateString('en-US', { timeZone: me.user.timezone, month: 'short', day: 'numeric', year: 'numeric' }) : '');
const STATUS = { waiting: 'waiting for its first push', healthy: 'healthy', error: 'error', paused: 'paused' };
const FLASH = {
  setup: 'Setup needed: this server is not ready to save connections yet.',
  start: 'Could not start the sign-in. Try again.',
  state: 'That sign-in expired or came from another browser. Start it again from this page.',
  denied: 'Sign-in was cancelled, so nothing was connected.',
  token: 'The provider did not finish the sign-in. Try again.',
  no_refresh: 'The provider did not grant lasting read access. Remove the app from your account\'s connected apps, then sign in again.',
  save: 'The sign-in worked but could not be saved. Try again.',
  unknown: 'Unknown source.',
};

function sourceRows(rows) {
  if (!rows.length) return '';
  return `<ul class="src-rows">${rows.map((s) => `<li><span class="dot ${esc(s.status)}" title="${esc(s.status)}"></span>
    <span>${esc(s.label)}</span> <span class="chip ${s.scope === 'personal' ? 'personal' : 'work'}">${s.scope === 'personal' ? 'Personal' : 'Work'}</span>
    <span class="muted small">${s.status === 'waiting' ? esc(STATUS.waiting) : `${Number(s.items || 0).toLocaleString()} items · last push ${esc(ago(s.last_push_at))}`}${s.last_error ? ` · <span class="err-text">${esc(s.last_error)}</span>` : ''}</span></li>`).join('')}</ul>`;
}

function passwordForm(p, replacing) {
  return `<form class="pw-form" data-provider="${p.id}" autocomplete="off">
    <div class="form-grid">
      <div class="field"><label for="${p.id}-email">${p.id === 'apple' ? 'Apple ID email' : 'Yahoo email'}</label><input id="${p.id}-email" name="email" type="email" autocomplete="off" required></div>
      <div class="field"><label for="${p.id}-pw">App-specific password</label><input id="${p.id}-pw" name="password" type="password" autocomplete="new-password" required minlength="8" maxlength="80" spellcheck="false"></div>
    </div>
    <p class="small muted">${esc(p.help || '')}</p>
    <div class="connect-actions"><button class="btn primary">${replacing ? 'Replace' : 'Connect'}</button>${replacing ? '<button type="button" class="btn ghost" data-cancel>Cancel</button>' : ''}</div>
  </form>`;
}

function providerCard(p) {
  const chip = { setup_needed: '<span class="chip warn">Setup needed</span>', coming_soon: '<span class="chip">Coming soon</span>', connected: '<span class="chip good">Connected</span>', not_connected: '' }[p.state] || '';
  let body = '';
  if (p.state === 'setup_needed') {
    body = '<p class="small muted">Connections can be saved once the server\'s encryption key is set up.</p>';
  } else if (p.state === 'coming_soon') {
    body = `<p class="small muted">"Sign in with ${p.id === 'google' ? 'Google' : 'Microsoft'}" is coming soon: its app registration is not set up on the server yet. Until then Claude's sync routine keeps reading these through Claude's own connectors.</p>`;
  } else if (p.state === 'connected') {
    const test = p.last_test_at ? `<span class="chip ${p.last_test_ok ? 'good' : 'bad'}" title="${esc(p.last_test_message || '')}">${p.last_test_ok ? 'Test passed' : 'Test failed'} ${esc(ago(p.last_test_at))}</span>` : '';
    body = `<p class="connected-line">Connected on ${esc(day(p.connected_at))}${p.account ? ` <span class="muted small">(${esc(p.account)})</span>` : ''}</p>
      ${p.last_test_message && p.last_test_ok === false ? `<p class="small err-text">${esc(p.last_test_message)}</p>` : ''}
      <div class="connect-actions">
        <button class="btn small" data-test="${p.id}">Test connection</button>
        ${p.kind === 'oauth' ? `<a class="btn small ghost" href="/api/connect/${p.id}/start">Replace</a>` : `<button class="btn small ghost" data-replace="${p.id}">Replace</button>`}
        <button class="btn small danger" data-disconnect="${p.id}">Disconnect</button>
        ${test}
      </div><div class="replace-slot" id="replace-${p.id}"></div>`;
  } else {
    body = p.kind === 'oauth'
      ? `<div class="connect-actions"><a class="btn primary" href="/api/connect/${p.id}/start">Sign in with ${p.id === 'google' ? 'Google' : 'Microsoft'}</a></div><p class="small muted">Read-only access. You approve it on ${p.id === 'google' ? 'Google' : 'Microsoft'}'s own sign-in page; this site never sees your password.</p>`
      : passwordForm(p, false);
  }
  return `<section class="panel" id="card-${p.id}"><h2>${esc(p.label)} ${chip}</h2><p class="muted small">${esc(p.blurb)}</p>${body}${sourceRows(p.sources)}</section>`;
}

function forwardingCard(f) {
  const body = f.address
    ? `<p class="small">Forward voicemail transcript emails and LinkedIn notification emails to:</p>
       <div class="secret"><code id="fwd-addr">${esc(f.address)}</code><button class="btn small" data-copy="#fwd-addr">Copy</button></div>
       <p class="small muted">Set it as the forwarding address in your carrier's voicemail-to-email settings and add a mail rule for LinkedIn notifications. Fred files them under Voicemail and LinkedIn.</p>`
    : `<p class="small muted"><span class="chip warn">Setup needed</span> No forwarding address is set up on the server yet. Until then Fred's sync routine picks voicemail transcripts and LinkedIn notification emails out of Outlook and Gmail.</p>`;
  return `<section class="panel"><h2>Voicemail and LinkedIn</h2><p class="muted small">Voicemail transcripts and LinkedIn notification emails.</p>${body}${sourceRows(f.sources)}</section>`;
}

function imessageCard(m) {
  const keys = m.keys.length
    ? `<ul class="src-rows">${m.keys.map((k) => `<li><span>${esc(k.name)}</span> <code>${esc(k.prefix)}…</code><span class="muted small">used ${esc(ago(k.last_used_at))}</span>
        <button class="btn small danger" data-revoke-mac="${esc(k.id)}">Revoke</button></li>`).join('')}</ul>`
    : '<p class="small muted">No Mac connected yet.</p>';
  return `<section class="panel"><h2>Messages on a Mac</h2>
    <p class="muted small">iMessage and SMS from the Messages app, sent by a small helper on the Mac. Each Mac gets its own key that can only send texts, shown once.</p>
    ${keys}
    <form id="mac-form" class="connect-actions"><input id="mac-name" type="text" placeholder="Mac name, e.g. Steve's MacBook Air" maxlength="60" required aria-label="Mac name"><button class="btn">Create Mac key</button></form>
    <div id="mac-key"></div>
    ${sourceRows(m.sources)}</section>`;
}

let page;
async function load() {
  page = await api('/api/connect');
  $('#setup').innerHTML = page.setup.ready ? '' : `<div class="notice bad" role="alert"><strong>Setup needed.</strong> ${esc(page.setup.message.replace(/^Setup needed:\s*/, ''))} Nothing can be saved until then.</div>`;
  $('#cards').innerHTML = [...page.providers.map(providerCard), forwardingCard(page.forwarding), imessageCard(page.imessage)].join('');
  $('#cards').removeAttribute('aria-busy');
  const label = (id) => (page.providers.find((p) => p.id === id) || {}).label || (id === 'imessage' ? 'Messages on a Mac' : id);
  const verb = { connect: 'connected', replace: 'replaced', disconnect: 'disconnected' };
  $('#audit').innerHTML = page.audit.length
    ? page.audit.map((a) => `<li><div class="main"><span class="title">${esc(label(a.provider))} ${esc(verb[a.action] || a.action)}</span><div class="meta"><span>by ${esc(a.who)}</span> · <span>${esc(new Date(a.at).toLocaleString('en-US', { timeZone: me.user.timezone }))}</span></div></div></li>`).join('')
    : '<li class="muted">Nothing connected from this page yet.</li>';
}

const qs = new URLSearchParams(location.search);
if (qs.get('connected') || qs.get('error')) {
  const ok = qs.get('connected');
  $('#flash').innerHTML = ok
    ? `<div class="notice" role="status">${esc(ok === 'google' ? 'Google' : ok === 'microsoft' ? 'Microsoft 365' : ok)} is connected.</div>`
    : `<div class="notice bad" role="alert">${esc(FLASH[qs.get('error')] || 'Something went wrong.')}</div>`;
  history.replaceState(null, '', '/connect');
}
await load();

document.addEventListener('submit', async (e) => {
  const f = e.target.closest('.pw-form');
  if (f) {
    e.preventDefault();
    const btn = f.querySelector('button.primary');
    const email = f.elements.email.value;
    const password = f.elements.password.value;
    f.elements.password.value = '';
    btn.disabled = true;
    try {
      await api(`/api/connect/${f.dataset.provider}`, { method: 'POST', body: { email, password } });
      toast('Saved securely');
      await load();
    } catch (ex) { toast(ex.message, 'err'); btn.disabled = false; }
    return;
  }
  if (e.target.id === 'mac-form') {
    e.preventDefault();
    try {
      const k = await api('/api/connect/imessage/keys', { method: 'POST', body: { device: $('#mac-name').value } });
      await load();
      $('#mac-key').innerHTML = `<div class="secret"><span class="small"><strong>Key for ${esc(k.name)}</strong> (copy it now; it won't be shown again)</span></div>
        <div class="secret"><code id="mac-key-val">${esc(k.key)}</code><button class="btn small" data-copy="#mac-key-val">Copy</button></div>
        <p class="small muted">The helper sends texts to <code>${esc(location.origin)}/api/agent/items</code> with <code>"connector": "imessage"</code> and <code>Authorization: Bearer ${esc(k.prefix)}…</code>.</p>`;
    } catch (ex) { toast(ex.message, 'err'); }
  }
});

document.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  const test = e.target.closest('[data-test]');
  const rep = e.target.closest('[data-replace]');
  const cancel = e.target.closest('[data-cancel]');
  const disc = e.target.closest('[data-disconnect]');
  const mac = e.target.closest('[data-revoke-mac]');
  try {
    if (copy) { await navigator.clipboard.writeText($(copy.dataset.copy).textContent); toast('Copied'); }
    if (test) {
      test.disabled = true; test.textContent = 'Testing…';
      const r = await api(`/api/connect/${test.dataset.test}/test`, { method: 'POST' });
      toast(r.message, r.ok ? 'ok' : 'err');
      await load();
    }
    if (rep) {
      const p = page.providers.find((x) => x.id === rep.dataset.replace);
      $(`#replace-${p.id}`).innerHTML = passwordForm(p, true);
    }
    if (cancel) cancel.closest('.replace-slot').innerHTML = '';
    if (disc && confirm('Disconnect this account? The saved password or sign-in is removed from the server. Items already imported stay.')) {
      await api(`/api/connect/${disc.dataset.disconnect}`, { method: 'DELETE' });
      toast('Disconnected');
      await load();
    }
    if (mac && confirm('Revoke this Mac key? That Mac will stop sending texts.')) {
      await api(`/api/connect/imessage/keys/${mac.dataset.revokeMac}`, { method: 'DELETE' });
      toast('Key revoked');
      await load();
    }
  } catch (ex) { toast(ex.message, 'err'); if (test) await load().catch(() => {}); }
});
