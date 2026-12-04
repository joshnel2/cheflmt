// Everything the dashboard, the MCP server and agents read or change in one person's data.
// `acct` is always { user (profile), keys } for ONE person; nothing here can reach anyone else's file.
import { HttpError } from './http.js';
import { load, change, logActivity, nextId, putBrief, addToOutbox, upsertItems, meetingTodos } from './store.js';
import { CATALOG, PILOTS } from './catalog.js';

// Valley (Fulfil) figures, loaded only when used so the personal dashboard works without the database.
const NO_VALLEY = { valleySeries: async () => [], valleyInventoryRows: async () => [], valleyAccountNotes: async () => ({}), valleyForTools: async () => null };
const bridge = () => import('./finance/bridge.js').catch(() => NO_VALLEY);

const lim = (n, d = 20, max = 100) => Math.max(1, Math.min(max, parseInt(n, 10) || d));
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + '…' : s || '');
const ms = (t) => (t ? new Date(t).getTime() : 0);
const now = () => new Date().toISOString();
const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';
const live = (x) => !x.archived_at;
const localDate = (tz, t = new Date()) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz });

function sourceOf(acct, slug) {
  const c = (acct.user.connectors || []).find((x) => x.slug === slug);
  return c ? c.label : slug || 'Upload';
}
const withSource = (acct, x) => ({ ...x, source: sourceOf(acct, x.connector) });

function itemOr404(d, id) {
  const it = d.items.find((x) => x.id === Number(id));
  if (!it) throw new HttpError(404, 'Not found.');
  return it;
}

// ---------------------------------------------------------------- search
function snippet(text, words) {
  const low = text.toLowerCase();
  let at = -1;
  for (const w of words) { const i = low.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, at - 60);
  let s = (start ? '…' : '') + text.slice(start, start + 220).replace(/\s+/g, ' ');
  for (const w of words) s = s.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (m) => `[[${m}]]`);
  return s;
}

export async function search(acct, query, { kind, scope, limit } = {}) {
  const words = String(query || '').toLowerCase().split(/\s+/).map((w) => w.replace(/^["'-]+|["']+$/g, '')).filter((w) => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const d = await load(acct);
  const out = [];
  const score = (fields) => {
    let s = 0;
    for (const w of words) {
      let hit = 0;
      for (const [text, weight] of fields) if (text && text.toLowerCase().includes(w)) hit += weight;
      if (!hit) return 0;
      s += hit;
    }
    return s;
  };
  for (const it of d.items) {
    if (!live(it) || (kind && it.kind !== kind) || (scope && it.scope !== scope)) continue;
    const s = score([[it.title, 3], [it.author, 2], [it.body, 1], [JSON.stringify(it.data || {}), 0.5]]);
    if (s) out.push({ type: 'item', id: it.id, kind: it.kind, scope: it.scope, title: it.title, source: sourceOf(acct, it.connector), at: it.occurred_at || it.starts_at || it.created_at, snippet: snippet(it.body || it.title || '', words), rank: s });
  }
  if (!kind || kind === 'file') {
    for (const f of d.files) {
      if (!live(f)) continue;
      const s = score([[f.name, 3], [f.text, 1]]);
      if (s) out.push({ type: 'file', id: f.id, kind: 'file', scope: f.scope || 'work', title: f.name, source: sourceOf(acct, f.connector), at: f.created_at, snippet: snippet(f.text || f.name, words), rank: s });
    }
  }
  if (!kind) {
    for (const t of d.todos) {
      if (!live(t)) continue;
      const s = score([[t.title, 2], [t.notes, 1]]);
      if (s) out.push({ type: 'todo', id: t.id, kind: 'todo', scope: t.scope, title: t.title, source: 'To-dos', at: t.created_at, snippet: t.notes || '', rank: s * 0.5 });
    }
  }
  return out.sort((a, b) => b.rank - a.rank || ms(b.at) - ms(a.at)).slice(0, lim(limit, 25, 100)).map(({ rank, ...r }) => ({ ...r, snippet: clip(r.snippet, 300) }));
}

export async function getItem(acct, id) {
  const d = await load(acct);
  return withSource(acct, itemOr404(d, id));
}

// ---------------------------------------------------------------- today at a glance
export async function glance(acct) {
  const d = await load(acct);
  const tz = acct.user.timezone;
  const today = localDate(tz);
  const events = d.items.filter((x) => live(x) && ['event', 'meeting'].includes(x.kind) && x.starts_at && !['cancelled', 'declined'].includes(x.status));
  const next = events.filter((e) => ms(e.starts_at) > Date.now()).sort((a, b) => ms(a.starts_at) - ms(b.starts_at))[0];
  const flagged = new Set(d.flags.filter((f) => f.kind === 'priority' && !f.resolved_at).map((f) => f.item_id));
  return {
    next_meeting: next ? { id: next.id, title: next.title, starts_at: next.starts_at, ends_at: next.ends_at, scope: next.scope, source: sourceOf(acct, next.connector), location: next.data && next.data.location } : null,
    priority_unread: d.items.filter((x) => live(x) && flagged.has(x.id) && (x.data?.unread === undefined || truthy(x.data.unread))).length,
    reminders_due: d.todos.filter((t) => live(t) && !t.done_at && t.due_at && localDate(tz, t.due_at) <= today).length,
    approvals_pending: d.approvals.filter((a) => a.status === 'pending').length,
    events_today: events.filter((e) => localDate(tz, e.starts_at) === today).length,
  };
}

// ---------------------------------------------------------------- windows
const inbound = (x) => (x.data?.direction || 'in') === 'in';

export async function priorityInbox(acct, limit = 15) {
  const d = await load(acct);
  const flags = d.flags.filter((f) => f.kind === 'priority' && !f.resolved_at);
  const rows = flags.map((f) => {
    const i = d.items.find((x) => x.id === f.item_id && live(x));
    return i && { flag_id: f.id, summary: f.summary, reason: f.reason, draft_reply: f.draft_reply, score: f.score, id: i.id, title: i.title, author: i.author, occurred_at: i.occurred_at, scope: i.scope, source: sourceOf(acct, i.connector), from_email: i.data?.from_email, vip: isVip(acct, i) };
  }).filter(Boolean).sort((a, b) => (b.vip - a.vip) || b.score - a.score || ms(b.occurred_at) - ms(a.occurred_at)).slice(0, lim(limit, 15));
  if (rows.length) return { triaged: true, items: rows };
  const recent = d.items.filter((x) => live(x) && x.kind === 'email' && inbound(x) && (x.data?.unread === undefined || truthy(x.data.unread)))
    .sort((a, b) => ms(b.occurred_at) - ms(a.occurred_at)).slice(0, lim(limit, 15))
    .map((i) => ({ id: i.id, title: i.title, author: i.author, occurred_at: i.occurred_at, scope: i.scope, source: sourceOf(acct, i.connector), summary: clip(i.body, 180) }));
  return { triaged: false, items: recent };
}

export async function resolveFlag(acct, flagId) {
  const { result } = await change(acct, (d) => {
    const f = d.flags.find((x) => x.id === Number(flagId));
    if (!f) throw new HttpError(404, 'Not found.');
    f.resolved_at = now();
    return { id: f.id };
  });
  return result;
}

export async function calendar(acct, { from, to } = {}) {
  const start = from ? new Date(from) : new Date(Date.now() - 2 * 3600e3);
  const end = to ? new Date(to) : new Date(start.getTime() + 7 * 86400e3);
  if (isNaN(start) || isNaN(end)) throw new HttpError(400, 'Bad date.');
  const d = await load(acct);
  const events = d.items
    .filter((x) => live(x) && ['event', 'meeting', 'travel'].includes(x.kind) && x.starts_at && !['cancelled', 'declined'].includes(x.status))
    .filter((x) => ms(x.starts_at) < end.getTime() && (ms(x.ends_at) || ms(x.starts_at) + 30 * 60e3) > start.getTime())
    .sort((a, b) => ms(a.starts_at) - ms(b.starts_at)).slice(0, 300)
    .map((x) => ({ id: x.id, title: x.title, starts_at: x.starts_at, ends_at: x.ends_at, scope: x.scope, status: x.status, source: sourceOf(acct, x.connector), calendar_name: x.data?.calendar_name || null, location: x.data?.location || null, all_day: truthy(x.data?.all_day), attendees: x.data?.attendees || null, family_member: x.data?.family_member || null, conflicts_with: [] }));
  const timed = events.filter((e) => !e.all_day);
  for (let a = 0; a < timed.length; a++) {
    const aEnd = ms(timed[a].ends_at) || ms(timed[a].starts_at) + 30 * 60e3;
    for (let b = a + 1; b < timed.length; b++) {
      if (ms(timed[b].starts_at) >= aEnd) break;
      timed[a].conflicts_with.push(timed[b].id);
      timed[b].conflicts_with.push(timed[a].id);
    }
  }
  return events;
}

export async function listTodos(acct, { includeDone = false, limit = 50 } = {}) {
  const d = await load(acct);
  const dayAgo = Date.now() - 86400e3;
  return d.todos
    .filter((t) => live(t) && (includeDone || !t.done_at || ms(t.done_at) > dayAgo))
    .sort((a, b) => (!!a.done_at - !!b.done_at) || ((ms(a.due_at) || Infinity) - (ms(b.due_at) || Infinity)) || ms(b.created_at) - ms(a.created_at))
    .slice(0, lim(limit, 50, 200))
    .map((t) => {
      const i = t.item_id ? d.items.find((x) => x.id === t.item_id) : null;
      const { synced, ...row } = t;
      return { ...row, scope: t.scope || 'work', from_title: i ? i.title : null, from_kind: i ? i.kind : null, source_label: t.connector || i?.connector ? sourceOf(acct, t.connector || i.connector) : null };
    });
}

export async function addTodo(acct, { title, notes, due_at, scope = 'work', source = 'user', item_id = null }, actor = 'user') {
  title = String(title || '').trim().slice(0, 300);
  if (!title) throw new HttpError(400, 'A to-do needs a title.');
  let due = null;
  if (due_at) {
    due = new Date(due_at);
    if (isNaN(due)) throw new HttpError(400, 'Bad due date.');
  }
  const { result } = await change(acct, (d) => {
    if (item_id) itemOr404(d, item_id);
    if (item_id && d.todos.some((t) => t.item_id === Number(item_id) && t.title === title)) return { duplicate: true, message: 'That to-do is already on the list.' };
    const t = { id: nextId(d), title, notes: notes ? String(notes).slice(0, 4000) : null, due_at: due ? due.toISOString() : null, done_at: null, source, item_id: item_id ? Number(item_id) : null, scope: scope === 'personal' ? 'personal' : 'work', archived_at: null, created_at: now() };
    d.todos.push(t);
    logActivity(d, actor, 'todo_added', { todo_id: t.id });
    return t;
  });
  return result;
}

export async function updateTodo(acct, id, { done, title, due_at, notes }) {
  const { result } = await change(acct, (d) => {
    const t = d.todos.find((x) => x.id === Number(id) && live(x));
    if (!t) throw new HttpError(404, 'Not found.');
    if (done != null) t.done_at = done ? t.done_at || now() : null;
    if (title) t.title = String(title).slice(0, 300);
    if (notes != null) t.notes = String(notes).slice(0, 4000);
    if (due_at === '' || due_at === null) t.due_at = null;
    else if (due_at !== undefined) {
      const dd = new Date(due_at);
      if (isNaN(dd)) throw new HttpError(400, 'Bad due date.');
      t.due_at = dd.toISOString();
    }
    return { ...t };
  });
  return result;
}

export async function archiveTodo(acct, id) {
  const { result } = await change(acct, (d) => {
    const t = d.todos.find((x) => x.id === Number(id) && live(x));
    if (!t) throw new HttpError(404, 'Not found.');
    t.archived_at = now();
    return { id: t.id };
  });
  return result;
}

export async function meetings(acct) {
  const d = await load(acct);
  const cutoff = Date.now() - 21 * 86400e3;
  return d.items
    .filter((x) => live(x) && x.kind === 'meeting' && ms(x.starts_at || x.occurred_at) > cutoff && ms(x.starts_at || x.occurred_at) <= Date.now())
    .sort((a, b) => ms(b.starts_at || b.occurred_at) - ms(a.starts_at || a.occurred_at)).slice(0, 10)
    .map((m) => ({
      id: m.id, title: m.title, starts_at: m.starts_at, occurred_at: m.occurred_at, scope: m.scope, source: sourceOf(acct, m.connector), summary: clip(m.body, 400),
      action_items: d.todos.filter((t) => live(t) && t.item_id === m.id).map((t) => ({ id: t.id, title: t.title, due_at: t.due_at, done_at: t.done_at })),
    }));
}

export async function waitingOn(acct, { days = 2 } = {}) {
  const d = await load(acct);
  const out = [];
  for (const o of d.items) {
    if (!live(o) || o.kind !== 'email' || o.data?.direction !== 'out') continue;
    const age = Date.now() - ms(o.occurred_at);
    if (age < days * 86400e3 || age > 30 * 86400e3 || o.data?.expects_reply === false) continue;
    const replied = o.data?.thread_id && d.items.some((r) => r.kind === 'email' && r.data?.thread_id === o.data.thread_id && inbound(r) && ms(r.occurred_at) > ms(o.occurred_at));
    if (!replied) out.push({ id: o.id, title: o.title, occurred_at: o.occurred_at, scope: o.scope, source: sourceOf(acct, o.connector), to: o.data?.to || null, days_waiting: Math.floor(age / 86400e3) });
  }
  return out.sort((a, b) => ms(a.occurred_at) - ms(b.occurred_at)).slice(0, 25);
}

export async function keyAccounts(acct) {
  const d = await load(acct);
  const notes = d.items.filter((x) => live(x) && x.kind === 'account').sort((a, b) => ms(b.occurred_at) - ms(a.occurred_at));
  const byName = new Map();
  for (const n of notes) {
    const key = n.data?.account || n.title;
    if (!byName.has(key)) byName.set(key, n);
  }
  const names = [...new Set([...(acct.user.settings?.key_accounts || []), ...byName.keys()])];
  const valley = await (await bridge()).valleyAccountNotes(acct.user);
  return names.map((name) => {
    const n = byName.get(name);
    return { name, status: n ? n.status : null, note: n ? clip(n.body, 400) : null, updated_at: n ? n.occurred_at : null, source: n ? sourceOf(acct, n.connector) : null, valley: valley[name] || null };
  });
}

export async function metrics(acct) {
  const d = await load(acct);
  const cutoff = Date.now() - 120 * 86400e3;
  const series = new Map();
  for (const x of d.items) {
    if (!live(x) || x.kind !== 'metric' || !x.data?.name || ms(x.occurred_at || x.created_at) < cutoff) continue;
    const v = num(x.data.value);
    if (v === null) continue;
    if (!series.has(x.data.name)) series.set(x.data.name, { name: x.data.name, unit: x.data.unit || null, group: x.data.group || null, source: sourceOf(acct, x.connector), points: [] });
    series.get(x.data.name).points.push({ at: x.occurred_at || x.created_at, value: v });
  }
  for (const s of series.values()) s.points.sort((a, b) => ms(a.at) - ms(b.at));
  // Valley figures from Fulfil (people with Valley access only).
  return [...series.values(), ...(await (await bridge()).valleySeries(acct.user))];
}

export async function family(acct) {
  const d = await load(acct);
  const cutoff = Date.now() - 86400e3;
  return d.items
    .filter((x) => live(x) && x.scope === 'personal' && ['event', 'travel', 'note', 'reminder', 'home'].includes(x.kind) && ms(x.ends_at || x.starts_at || x.occurred_at || x.created_at) > cutoff)
    .sort((a, b) => ms(a.starts_at || a.occurred_at) - ms(b.starts_at || b.occurred_at)).slice(0, 25)
    .map((x) => ({ id: x.id, kind: x.kind, title: x.title, starts_at: x.starts_at, ends_at: x.ends_at, occurred_at: x.occurred_at, scope: x.scope, source: sourceOf(acct, x.connector), calendar_name: x.data?.calendar_name || null, family_member: x.data?.family_member || null, category: x.data?.category || null, summary: clip(x.body, 200) }));
}

const MESSAGE_KINDS = ['email', 'message', 'voicemail', 'linkedin'];
export async function messages(acct, { kind, scope, unread, limit = 40 } = {}) {
  const d = await load(acct);
  const kinds = kind && MESSAGE_KINDS.includes(kind) ? [kind] : MESSAGE_KINDS;
  const flagged = new Map(d.flags.filter((f) => f.kind === 'priority' && !f.resolved_at).map((f) => [f.item_id, f]));
  return d.items
    .filter((x) => live(x) && kinds.includes(x.kind) && (!['work', 'personal'].includes(scope) || x.scope === scope) && (!unread || truthy(x.data?.unread)))
    .sort((a, b) => ms(b.occurred_at || b.created_at) - ms(a.occurred_at || a.created_at)).slice(0, lim(limit, 40, 200))
    .map((x) => ({
      id: x.id, kind: x.kind, title: x.title, author: x.author, scope: x.scope, occurred_at: x.occurred_at, source: sourceOf(acct, x.connector), preview: clip(x.body, 240),
      direction: x.data?.direction || 'in', unread: truthy(x.data?.unread), channel: x.data?.channel || null, from_email: x.data?.from_email || null, to: x.data?.to || null,
      thread_id: x.data?.thread_id || null, from_handle: x.data?.from_handle || null, is_group: truthy(x.data?.is_group), service: x.data?.service || null,
      flag_id: flagged.get(x.id)?.id || null, flag_summary: flagged.get(x.id)?.summary || null, vip: isVip(acct, x),
    }));
}

// Archived contacts are hidden unless include_archived is set (they are never deleted).
export async function contacts(acct, { query, limit = 100, include_archived = false } = {}) {
  const d = await load(acct);
  const ql = query ? String(query).toLowerCase() : null;
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const emailsOf = (x) => [...new Set([...list(x.data?.email), ...list(x.data?.emails)].map(String))];
  const phonesOf = (x) => [...new Set([...list(x.data?.phone), ...list(x.data?.phones)].map(String))];
  return d.items
    .filter((x) => (include_archived || live(x)) && x.kind === 'contact' && (!ql || [x.title, ...emailsOf(x), x.data?.company, x.data?.group].some((v) => v && String(v).toLowerCase().includes(ql))))
    .sort((a, b) => String(a.title).localeCompare(String(b.title))).slice(0, lim(limit, 100, 500))
    .map((x) => {
      const emails = emailsOf(x);
      const phones = phonesOf(x);
      return { id: x.id, name: x.title, scope: x.scope, source: sourceOf(acct, x.connector), email: emails[0] || null, emails, phone: phones[0] || null, phones, company: x.data?.company || null, group: x.data?.group || null, tags: x.data?.tags || null, last_interaction_at: x.data?.last_interaction_at || null, ...(x.archived_at ? { archived_at: x.archived_at } : {}) };
    });
}

export async function listFiles(acct, limit = 30) {
  const d = await load(acct);
  return d.files.filter(live).sort((a, b) => ms(b.created_at) - ms(a.created_at)).slice(0, lim(limit, 30, 200))
    .map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, extract_status: f.extract_status, created_at: f.created_at, scope: f.scope || 'work', source: sourceOf(acct, f.connector) }));
}

export async function readFileText(acct, id, maxChars = 50000) {
  const d = await load(acct);
  const f = d.files.find((x) => x.id === Number(id) && live(x));
  if (!f) throw new HttpError(404, 'Not found.');
  return { id: f.id, name: f.name, mime: f.mime, size: f.size, extract_status: f.extract_status, created_at: f.created_at, scope: f.scope || 'work', source: sourceOf(acct, f.connector), text: clip(f.text, maxChars) };
}

export async function inventory(acct) {
  const d = await load(acct);
  const latest = new Map();
  for (const x of d.items) {
    if (!live(x) || x.kind !== 'inventory') continue;
    const k = `${x.data?.sku}|${x.data?.location}`;
    const cur = latest.get(k);
    if (!cur || ms(x.occurred_at || x.updated_at) > ms(cur.occurred_at || cur.updated_at)) latest.set(k, x);
  }
  const own = [...latest.values()].slice(0, 500).map((x) => ({
    id: x.id, sku: x.data?.sku || null, item: x.title, location: x.data?.location || null, brand: x.data?.brand || null,
    on_hand: num(x.data?.on_hand), unit: x.data?.unit || null, reorder_point: num(x.data?.reorder_point), oldest_lot_date: x.data?.oldest_lot_date || null,
    as_of: x.occurred_at || x.updated_at, source: sourceOf(acct, x.connector),
  })).sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
  return [...own, ...(await (await bridge()).valleyInventoryRows(acct.user))];
}

export async function deductions(acct) {
  const d = await load(acct);
  return d.items.filter((x) => live(x) && x.kind === 'deduction' && (x.status || 'open') !== 'closed')
    .map((x) => ({ id: x.id, title: x.title, status: x.status, amount: num(x.data?.amount), retailer: x.data?.retailer || null, invoice: x.data?.invoice || null, reason_code: x.data?.reason_code || null, recommendation: x.data?.recommendation || null, occurred_at: x.occurred_at, source: sourceOf(acct, x.connector) }))
    .sort((a, b) => (b.amount || 0) - (a.amount || 0)).slice(0, 100);
}

export async function latestBrief(acct, kind = 'morning') {
  const d = await load(acct);
  return d.briefs.filter((b) => b.kind === kind).sort((a, b) => (a.for_date < b.for_date ? 1 : -1))[0] || null;
}

export async function briefFor(acct, kind, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'Date must be YYYY-MM-DD.');
  const d = await load(acct);
  return d.briefs.find((b) => b.kind === kind && b.for_date === date) || null;
}

// The company integration plan (shared, not personal).
export function rollout() {
  return { systems: CATALOG.map((s, i) => ({ id: i + 1, ...s, owner: null })), pilots: PILOTS.map((p, i) => ({ id: i + 1, ...p, owner: null, target_date: null, status: 'Not started' })) };
}

// ---------------------------------------------------------------- written back by Claude (MCP) or agents
const BRIEF_KINDS = ['morning', 'weekly', 'sales_weekly', 'pulse', 'meeting_prep'];
export async function saveBrief(acct, { kind = 'morning', spoken = '', markdown, date, based_on_ids = [] }, actor = 'mcp') {
  if (!BRIEF_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${BRIEF_KINDS.join(', ')}`);
  const content = String(markdown || '').trim();
  if (!content) throw new HttpError(400, 'The brief needs content (markdown).');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'date must be YYYY-MM-DD.');
  const { result } = await change(acct, (d) => {
    const ids = new Set(d.items.map((x) => x.id));
    const based = (Array.isArray(based_on_ids) ? based_on_ids : []).map(Number).filter((n) => ids.has(n)).slice(0, 500);
    const row = putBrief(d, { kind, for_date: date || localDate(acct.user.timezone), spoken: String(spoken).slice(0, 2000), content: content.slice(0, 100000), based_on: { items: based } }, actor);
    logActivity(d, actor, 'brief_saved', { kind });
    return { id: row.id, kind: row.kind, for_date: row.for_date };
  });
  return result;
}

export async function untriagedEmails(acct, limit = 25) {
  const d = await load(acct);
  const cutoff = Date.now() - 7 * 86400e3;
  return d.items.filter((x) => live(x) && x.kind === 'email' && !x.triaged_at && inbound(x) && ms(x.occurred_at || x.created_at) > cutoff)
    .sort((a, b) => ms(b.occurred_at) - ms(a.occurred_at)).slice(0, lim(limit, 25, 50))
    .map((x) => ({ id: x.id, title: x.title, author: x.author, from_email: x.data?.from_email || null, occurred_at: x.occurred_at, scope: x.scope, source: sourceOf(acct, x.connector), body: clip(x.body, 3000) }));
}

export async function markTriaged(acct, ids) {
  const list = new Set((Array.isArray(ids) ? ids : []).map(Number));
  const { result } = await change(acct, (d) => {
    let marked = 0;
    for (const x of d.items) if (list.has(x.id) && !x.triaged_at) { x.triaged_at = now(); marked++; }
    return { marked };
  });
  return result;
}

export async function flagItem(acct, { item_id, summary, reason, draft_reply, score = 70 }, actor = 'mcp') {
  const s = String(summary || '').trim();
  if (!s) throw new HttpError(400, 'A flag needs a one-line summary.');
  const { result } = await change(acct, (d) => {
    const it = itemOr404(d, item_id);
    let f = d.flags.find((x) => x.item_id === it.id && x.kind === 'priority');
    if (!f) { f = { id: nextId(d), item_id: it.id, kind: 'priority', created_at: now() }; d.flags.push(f); }
    Object.assign(f, { summary: s.slice(0, 300), reason: reason ? String(reason).slice(0, 300) : null, draft_reply: draft_reply ? String(draft_reply).slice(0, 8000) : null, score: Math.max(0, Math.min(100, parseInt(score, 10) || 70)), resolved_at: null });
    it.triaged_at = now();
    logActivity(d, actor, 'email_flagged', { item_id: it.id });
    return { flag_id: f.id, item_id: it.id };
  });
  return result;
}

export async function activity(acct, limit = 100) {
  const d = await load(acct);
  return d.activity.slice(0, limit);
}

export async function usage(acct) {
  const d = await load(acct);
  const cutoff = Date.now() - 30 * 86400e3;
  const counts = new Map();
  for (const a of d.activity) {
    if (ms(a.at) < cutoff || !['mcp', 'agent'].includes(a.actor)) continue;
    const k = `${a.actor}|${a.action}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts].map(([k, n]) => ({ actor_type: k.split('|')[0], action: k.split('|')[1], n })).sort((a, b) => b.n - a.n);
}

// ---------------------------------------------------------------- approvals
const IN_APP = new Set(['merge_contacts', 'archive_contacts', 'archive_items']);
export const ACTION_TYPES = ['send_email', 'reply_email', 'accept_event', 'decline_event', 'create_event', 'move_event', 'cancel_event', 'junk_email', 'unsubscribe', 'send_text', 'merge_contacts', 'archive_contacts', 'archive_items', 'other'];

export async function listApprovals(acct, status = 'pending', limit = 50) {
  const d = await load(acct);
  return d.approvals.filter((a) => status === 'all' || a.status === status)
    .sort((a, b) => ms(b.created_at) - ms(a.created_at)).slice(0, lim(limit, 50, 200))
    .map((a) => ({ ...a, connector: a.connector ? sourceOf(acct, a.connector) : null }));
}

export function checkApproval({ action_type, title, payload = {} }) {
  if (!ACTION_TYPES.includes(action_type)) throw new HttpError(400, `Unknown action type. Use one of: ${ACTION_TYPES.join(', ')}`);
  if (!String(title || '').trim()) throw new HttpError(400, 'An approval needs a title.');
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'payload must be an object.');
  for (const k of ['merge_ids', 'contact_ids', 'item_ids']) if (payload[k] != null && !Array.isArray(payload[k])) throw new HttpError(400, `${k} must be a list.`);
  if (action_type === 'merge_contacts' && (!payload.keep_id || !(payload.merge_ids || []).length)) throw new HttpError(400, 'A merge needs keep_id and at least one merge_ids entry.');
  if (action_type === 'archive_contacts' && !(payload.contact_ids || []).length) throw new HttpError(400, 'List the contact_ids to archive.');
}

export async function createApproval(acct, { action_type, title, detail, payload = {}, item_id = null }, requestedBy) {
  checkApproval({ action_type, title, payload });
  const { result } = await change(acct, (d) => {
    let connector = payload.connector && (acct.user.connectors || []).some((c) => c.slug === payload.connector) ? payload.connector : null;
    if (item_id) connector = connector || itemOr404(d, item_id).connector;
    const ids = [...(payload.merge_ids || []), ...(payload.contact_ids || []), ...(payload.item_ids || []), ...(payload.keep_id ? [payload.keep_id] : [])].map(Number);
    const own = new Set(d.items.map((x) => x.id));
    if (ids.some((n) => !own.has(n))) throw new HttpError(400, 'Some of those records were not found.');
    const a = { id: nextId(d), action_type, title: String(title).trim().slice(0, 300), detail: detail ? String(detail).slice(0, 20000) : null, payload, item_id: item_id ? Number(item_id) : null, connector, requested_by: requestedBy, status: 'pending', decided_at: null, executed_at: null, result: null, created_at: now() };
    d.approvals.push(a);
    logActivity(d, requestedBy === 'cron' ? 'system' : requestedBy, 'approval_requested', { approval_id: a.id, action_type });
    return { id: a.id, action_type: a.action_type, title: a.title, status: a.status, created_at: a.created_at };
  });
  if ((acct.user.settings?.auto_approve || []).includes(action_type)) return decideApproval(acct, result.id, 'approve', 'auto');
  return result;
}

export async function decideApproval(acct, id, decision, actor = 'user') {
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'Decision must be approve or reject.');
  const { result } = await change(acct, (d) => {
    const a = d.approvals.find((x) => x.id === Number(id));
    if (!a) throw new HttpError(404, 'Not found.');
    if (a.status !== 'pending') throw new HttpError(409, `Already ${a.status}.`);
    a.decided_at = now();
    if (decision === 'reject') {
      a.status = 'rejected';
      logActivity(d, actor, 'approval_rejected', { approval_id: a.id });
      return { id: a.id, status: a.status };
    }
    if (IN_APP.has(a.action_type)) {
      // Archive, never delete.
      const p = a.payload || {};
      const targets = new Set(((a.action_type === 'merge_contacts' ? p.merge_ids : p.contact_ids || p.item_ids) || []).map(Number));
      let n = 0;
      for (const x of d.items) {
        if (targets.has(x.id) && !x.archived_at) {
          x.archived_at = now();
          x.data = { ...(x.data || {}), archived_reason: a.action_type, merged_into: a.action_type === 'merge_contacts' ? Number(p.keep_id) : null };
          n++;
        }
      }
      if (a.action_type === 'merge_contacts' && p.merged_fields) {
        const keep = d.items.find((x) => x.id === Number(p.keep_id));
        if (keep) keep.data = { ...(keep.data || {}), ...p.merged_fields };
      }
      Object.assign(a, { status: 'done', executed_at: now(), result: `Archived ${n} record(s).` });
    } else {
      Object.assign(a, { status: 'approved', result: 'Approved. Waiting for the agent that owns this account to carry it out.' });
    }
    logActivity(d, actor === 'auto' ? 'system' : actor, 'approval_approved', { approval_id: a.id, action_type: a.action_type });
    return { id: a.id, status: a.status, result: a.result, _approval: { ...a }, _secrets: d.agent_secrets };
  });
  // Hand approved outbound actions to the agents that look after that account.
  if (result.status === 'approved') {
    const a = result._approval;
    const it = a.item_id ? (await load(acct)).items.find((x) => x.id === a.item_id) : null;
    for (const k of acct.user.agent_keys || []) {
      if (k.revoked_at || !a.connector || !k.connectors.includes(a.connector) || !result._secrets[k.hash]) continue;
      await addToOutbox(acct.user.username, k.hash, result._secrets[k.hash], {
        id: a.id, action_type: a.action_type, title: a.title, detail: a.detail, payload: a.payload, item_id: a.item_id,
        item_external_id: it ? it.external_id : null, connector: a.connector, decided_at: a.decided_at,
      });
    }
  }
  return { id: result.id, status: result.status, result: result.result };
}

// ---------------------------------------------------------------- Claude syncing sources in (save_items)
// Claude reads Outlook/Teams/Gmail/Mac/etc. with its own connectors and saves what it finds here.
export async function saveItems(acct, { source, source_label, scope, items }, actor = 'mcp') {
  const slug = String(source || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  if (!slug) throw new HttpError(400, 'source is required, e.g. "outlook-work", "gmail", "icloud-calendar", "imessage".');
  const { normalizeItems } = await import('./ingest.js');
  const { updateProfile } = await import('./accounts.js');
  const conn = (acct.user.connectors || []).find((c) => c.slug === slug);
  const defScope = conn ? conn.scope : scope === 'personal' ? 'personal' : 'work';
  const rows = normalizeItems(items, defScope);
  const { result } = await change(acct, (d) => {
    const r = upsertItems(d, slug, rows);
    meetingTodos(d, acct.user.name.split(' ')[0].toLowerCase());
    logActivity(d, actor, 'items_saved', { source: slug, ...r });
    return r;
  });
  const at = now();
  await updateProfile(acct.user.username, (cur) => {
    const exists = cur.connectors.some((c) => c.slug === slug);
    const connectors = exists
      ? cur.connectors.map((c) => (c.slug === slug ? { ...c, status: 'healthy', last_error: null, last_push_at: at, push_count: (c.push_count || 0) + rows.length } : c))
      : [...cur.connectors, { slug, label: String(source_label || slug).slice(0, 100), scope: defScope, system: 'Claude', status: 'healthy', last_push_at: at, last_error: null, push_count: rows.length, created_at: at }];
    return { ...cur, connectors };
  });
  return { source: slug, ...result };
}

// ---------------------------------------------------------------- VIPs, projects, news, Company Pulse
const vipList = (acct) => (acct.user.settings?.vip || []).map((v) => String(v).toLowerCase());
export function isVip(acct, x) {
  const vips = vipList(acct);
  if (!vips.length) return false;
  const who = [x.author, x.data?.from_email, x.from_email].filter(Boolean).map((s) => String(s).toLowerCase());
  return who.some((w) => vips.some((v) => w.includes(v)));
}

export async function setVip(acct, { add = [], remove = [] }) {
  const { updateProfile } = await import('./accounts.js');
  const next = await updateProfile(acct.user.username, (cur) => {
    const set = new Set((cur.settings?.vip || []).map(String));
    for (const a of add || []) if (String(a).trim()) set.add(String(a).trim().slice(0, 120));
    for (const r of remove || []) set.delete(String(r).trim());
    return { ...cur, settings: { ...cur.settings, vip: [...set].slice(0, 200) } };
  });
  return { vip: next.settings.vip };
}

export async function projects(acct) {
  const d = await load(acct);
  return d.items.filter((x) => live(x) && x.kind === 'project')
    .sort((a, b) => ms(b.updated_at) - ms(a.updated_at)).slice(0, 40)
    .map((x) => ({ id: x.id, title: x.title, status: x.status, note: clip(x.body, 300), owner: x.data?.owner || null, next_step: x.data?.next_step || null, due: x.data?.due || null, scope: x.scope, updated_at: x.updated_at, source: sourceOf(acct, x.connector) }));
}

export async function news(acct) {
  const d = await load(acct);
  return d.items.filter((x) => live(x) && x.kind === 'news')
    .sort((a, b) => ms(b.occurred_at || b.created_at) - ms(a.occurred_at || a.created_at)).slice(0, 25)
    .map((x) => ({ id: x.id, title: x.title, summary: clip(x.body, 280), topic: x.data?.topic || null, url: x.data?.url || null, occurred_at: x.occurred_at, scope: x.scope, source: sourceOf(acct, x.connector) }));
}

export async function pulse(acct) {
  const d = await load(acct);
  const cutoff = Date.now() - 14 * 86400e3;
  const decisions = d.items.filter((x) => live(x) && x.kind === 'decision' && ms(x.occurred_at || x.created_at) > cutoff)
    .sort((a, b) => ms(b.occurred_at || b.created_at) - ms(a.occurred_at || a.created_at)).slice(0, 20)
    .map((x) => ({ id: x.id, title: x.title, who: x.author, occurred_at: x.occurred_at, note: clip(x.body, 240), source: sourceOf(acct, x.connector) }));
  const brief = d.briefs.filter((b) => b.kind === 'pulse').sort((a, b) => (a.for_date < b.for_date ? 1 : -1))[0] || null;
  return { brief, decisions };
}

export async function setLayout(acct, windows) {
  const { WINDOWS } = await import('./template.js');
  const { updateProfile } = await import('./accounts.js');
  const valid = new Set(WINDOWS.map((w) => w.id));
  const layout = [...new Set((Array.isArray(windows) ? windows : []).filter((id) => valid.has(id)))].slice(0, 8);
  if (!layout.length) throw new HttpError(400, `Pick from: ${WINDOWS.map((w) => `${w.id} (${w.title})`).join(', ')}`);
  await updateProfile(acct.user.username, (cur) => ({ ...cur, layout }));
  return { layout };
}

// ---------------------------------------------------------------- approved actions Claude can carry out itself
export async function claimApprovedActions(acct) {
  const { removeFromOutbox } = await import('./store.js');
  const { result } = await change(acct, (d) => {
    const list = d.approvals.filter((a) => a.status === 'approved');
    for (const a of list) Object.assign(a, { status: 'in_progress', result: `${acct.user.agent_name} is carrying this out.` });
    return { actions: list.map((a) => ({ ...a, item: a.item_id ? d.items.find((x) => x.id === a.item_id) || null : null })), secrets: { ...d.agent_secrets } };
  });
  // Take them out of agents' queues so nothing is done twice.
  for (const a of result.actions) {
    for (const k of acct.user.agent_keys || []) {
      if (result.secrets[k.hash]) await removeFromOutbox(acct.user.username, k.hash, result.secrets[k.hash], a.id).catch(() => {});
    }
  }
  return result.actions.map((a) => ({
    id: a.id, action_type: a.action_type, title: a.title, detail: a.detail, payload: a.payload, connector: a.connector,
    item: a.item ? { id: a.item.id, kind: a.item.kind, title: a.item.title, author: a.item.author, external_id: a.item.external_id, from_email: a.item.data?.from_email || null, thread_id: a.item.data?.thread_id || null } : null,
  }));
}

export async function reportActionResult(acct, id, ok, detail) {
  const { result } = await change(acct, (d) => {
    const a = d.approvals.find((x) => x.id === Number(id) && ['in_progress', 'approved'].includes(x.status));
    if (!a) throw new HttpError(404, 'No approved action with that id.');
    Object.assign(a, { status: ok === false ? 'failed' : 'done', executed_at: now(), result: String(detail || (ok === false ? 'Failed' : 'Done')).slice(0, 2000) });
    logActivity(d, 'mcp', 'action_executed', { approval_id: a.id, ok: ok !== false });
    return { id: a.id, status: a.status };
  });
  return result;
}
