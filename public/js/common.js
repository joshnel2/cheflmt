// Shared front-end helpers. No framework.
export const state = { me: null, csrf: null };

// Failsafe: never leave a gated page hidden for more than 5s, even if /api/me hangs.
try { setTimeout(() => document.documentElement.classList.add('auth-ready'), 5000); } catch { /* no window */ }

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
  try {
    const me = await api('/api/me');
    state.me = me;
    state.csrf = me.csrf;
    // Auth confirmed: reveal the page (gated pages stay hidden until now so a
    // logged-out load never flashes signed-in content before redirecting).
    document.documentElement.classList.add('auth-ready');
    return me;
  } catch (e) {
    // A 401 already redirected to /login in api(); for any other failure reveal
    // the page anyway so it can't get stuck on a blank gate.
    if (!/Signed out/.test(e.message)) document.documentElement.classList.add('auth-ready');
    throw e;
  }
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

// Small stroke icons for the bottom tab bar (24x24, inherit currentColor).
const TAB_ICON = {
  home: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5 10v9h14v-9"/>',
  my: '<circle cx="12" cy="8" r="3.4"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/>',
  valley: '<path d="M4 20V10M10 20V5M16 20v-8M22 20H2"/>',
  connect: '<path d="M9 15 15 9"/><path d="M8 11 6.2 12.8a3.3 3.3 0 0 0 4.7 4.7L12.7 15.7"/><path d="M16 13l1.8-1.8a3.3 3.3 0 0 0-4.7-4.7L11.3 8.3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M4.2 7l2.6 1.5M17.2 15.5 19.8 17M4.2 17l2.6-1.5M17.2 8.5 19.8 7"/>',
  admin: '<path d="M12 3l7 3v5c0 4.3-2.9 7.5-7 9-4.1-1.5-7-4.7-7-9V6z"/>',
};
const tabIcon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round">${TAB_ICON[name]}</svg>`;

export function topbar(active) {
  const me = state.me;
  const person = me.user.kind !== 'agent';
  const admin = me.user.role === 'admin';
  const finance = me.user.finance;
  // [href, key, label, short, icon, show]
  const items = [
    ['/', 'home', 'Dashboard', 'Home', 'home', true],
    ['/my', 'my', 'My dashboard', 'Mine', 'my', person],
    ['/valley', 'valley', 'Valley', 'Valley', 'valley', finance && person],
    ['/connect', 'connect', 'Connect', 'Connect', 'connect', person],
    ['/settings', 'settings', 'Settings', 'Settings', 'settings', true],
    ['/admin', 'admin', 'Admin', 'Admin', 'admin', admin],
  ].filter((i) => i[5]);

  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `
    <a class="brand" href="/"><span class="brand-mark">LMT</span><span class="brand-text"><strong>Dashboard</strong><small>${esc(me.org.name)}</small></span></a>
    <nav>
      ${items.map(([href, key, label]) => `<a href="${href}" class="${active === key ? 'on' : ''}">${esc(label)}</a>`).join('')}
    </nav>
    <div class="who"><span class="avatar" aria-hidden="true">${esc(me.user.name.split(' ').map((p) => p[0]).join('').slice(0, 2))}</span>
      <span class="who-name">${esc(me.user.name)}</span>
      <button class="btn ghost small" id="signout">Sign out</button></div>`;
  document.body.prepend(el);

  // Bottom tab bar for phones (CSS shows it only at narrow widths).
  const tabs = document.createElement('nav');
  tabs.className = 'tabbar';
  tabs.setAttribute('aria-label', 'Primary');
  tabs.innerHTML = items.map(([href, key, , short, icon]) =>
    `<a href="${href}" class="${active === key ? 'on' : ''}"${active === key ? ' aria-current="page"' : ''}>${tabIcon(icon)}<span>${esc(short)}</span></a>`).join('');
  document.body.appendChild(tabs);
  document.body.classList.add('has-tabbar');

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
