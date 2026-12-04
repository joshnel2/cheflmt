// Shared front-end helpers. No framework.
export const state = { me: null, csrf: null };

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  const opts = { method, headers: { ...headers }, credentials: 'same-origin' };
  if (method !== 'GET') opts.headers['X-CSRF-Token'] = state.csrf || '';
  if (raw) opts.body = raw;
  else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(path, opts);
  if (r.status === 401 && !path.startsWith('/api/auth/')) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Signed out');
  }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.error) || `Request failed (${r.status})`);
  return data;
}

export async function loadMe() {
  const me = await api('/api/me');
  state.me = me;
  state.csrf = me.csrf;
  return me;
}

export function toast(msg, kind = 'ok') {
  let host = $('#toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = msg;
  host.appendChild(t);
  setTimeout(() => t.classList.add('out'), 3600);
  setTimeout(() => t.remove(), 4200);
}

const tz = () => (state.me && state.me.user.timezone) || undefined;
export function fmtTime(t) {
  return t ? new Date(t).toLocaleTimeString('en-US', { timeZone: tz(), hour: 'numeric', minute: '2-digit' }) : '';
}
export function fmtDay(t) {
  if (!t) return '';
  const d = new Date(t);
  const key = (x) => x.toLocaleDateString('en-CA', { timeZone: tz() });
  const now = new Date();
  if (key(d) === key(now)) return 'Today';
  if (key(d) === key(new Date(now.getTime() + 86400e3))) return 'Tomorrow';
  if (key(d) === key(new Date(now.getTime() - 86400e3))) return 'Yesterday';
  return d.toLocaleDateString('en-US', { timeZone: tz(), weekday: 'short', month: 'short', day: 'numeric' });
}
export function fmtWhen(t) {
  return t ? `${fmtDay(t)} · ${fmtTime(t)}` : '';
}
export function ago(t) {
  if (!t) return 'never';
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function money(n) {
  return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
export function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function scopeChip(scope) {
  return scope === 'personal' ? '<span class="chip personal">Personal</span>' : '<span class="chip work">Work</span>';
}
export function sourceChip(source) {
  return source ? `<span class="chip source">${esc(source)}</span>` : '';
}

// Small, safe Markdown: escape first, then a handful of patterns. #123 becomes a link to that item.
export function md(text) {
  const lines = esc(text || '').split(/\r?\n/);
  const out = [];
  let list = null;
  const inline = (s) =>
    s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*(?!\s)(.+?)\*/g, '$1<em>$2</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/(^|[\s(])#(\d{1,9})\b/g, '$1<a href="#" class="item-ref" data-item="$2">#$2</a>');
  for (const line of lines) {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    const li = line.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)$/);
    if (li) {
      if (!list) { list = []; }
      list.push(`<li>${inline(li[1])}</li>`);
      continue;
    }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    if (h) out.push(`<h${Math.min(h[1].length + 2, 6)}>${inline(h[2])}</h${Math.min(h[1].length + 2, 6)}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('');
}

export function topbar(active) {
  const me = state.me;
  const admin = me.user.role === 'admin' ? `<a href="/admin" class="${active === 'admin' ? 'on' : ''}">Admin</a>` : '';
  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `
    <a class="brand" href="/"><span class="brand-mark">LMT</span><span class="brand-text"><strong>Dashboard</strong><small>${esc(me.org.name)}</small></span></a>
    <nav>
      <a href="/" class="${active === 'home' ? 'on' : ''}">Dashboard</a>
      ${me.user.kind === 'agent' ? '' : `<a href="/my" class="${active === 'my' ? 'on' : ''}">My dashboard</a>`}
      ${me.user.finance && me.user.kind !== 'agent' ? `<a href="/valley" class="${active === 'valley' ? 'on' : ''}">Valley</a>` : ''}
      ${me.user.kind === 'agent' ? '' : `<a href="/connect" class="${active === 'connect' ? 'on' : ''}">Connect</a>`}
      <a href="/settings" class="${active === 'settings' ? 'on' : ''}">Settings</a>
      ${admin}
    </nav>
    <div class="who"><span class="avatar" aria-hidden="true">${esc(me.user.name.split(' ').map((p) => p[0]).join('').slice(0, 2))}</span>
      <span class="who-name">${esc(me.user.name)}</span>
      <button class="btn ghost small" id="signout">Sign out</button></div>`;
  document.body.prepend(el);
  $('#signout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.href = '/login';
  });
}

export function modal(title, html) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="modal-head"><h3>${esc(title)}</h3><button class="icon-btn" data-close aria-label="Close">✕</button></div>
    <div class="modal-body">${html}</div></div>`;
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => e.key === 'Escape' && close();
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(wrap);
  wrap.querySelector('[data-close]').focus();
  return { el: wrap, close };
}

export async function openItem(id) {
  try {
    const it = await api(`/api/items/${id}`);
    const when = it.starts_at ? `${fmtWhen(it.starts_at)}${it.ends_at ? ` – ${fmtTime(it.ends_at)}` : ''}` : fmtWhen(it.occurred_at);
    modal(it.title || it.kind, `
      <div class="meta-row">${scopeChip(it.scope)} ${sourceChip(it.source)} <span class="chip">${esc(it.kind)}</span></div>
      ${it.author ? `<p class="muted">From ${esc(it.author)}${it.data && it.data.from_email ? ` &lt;${esc(it.data.from_email)}&gt;` : ''}</p>` : ''}
      ${when ? `<p class="muted">${esc(when)}</p>` : ''}
      ${it.status ? `<p><span class="chip">${esc(it.status)}</span></p>` : ''}
      <div class="item-body">${esc(it.body || '').replace(/\n/g, '<br>') || '<span class="muted">No text.</span>'}</div>`);
  } catch (e) {
    toast(e.message, 'err');
  }
}

document.addEventListener('click', (e) => {
  const ref = e.target.closest('[data-item]');
  if (ref) {
    e.preventDefault();
    openItem(ref.dataset.item);
  }
});
