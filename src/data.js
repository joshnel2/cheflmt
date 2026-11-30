// All reads and writes of personal data. EVERY function takes userId and filters on it.
// The dashboard API, the MCP server and the "Talk to Fred" box all go through here.
import { q, one } from './db.js';
import { HttpError } from './http.js';
import { log } from './auth.js';

const lim = (n, d = 20, max = 100) => Math.max(1, Math.min(max, parseInt(n, 10) || d));
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + '…' : s || '');

// ---------- search across everything ingested for this user
export async function search(userId, query, { kind, scope, limit } = {}) {
  const text = String(query || '').trim().slice(0, 200);
  if (!text) return [];
  const n = lim(limit, 25, 100);
  const like = `%${text.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
  const items = await q(
    `SELECT 'item' AS type, i.id, i.kind, i.scope, i.title, c.label AS source,
            coalesce(i.occurred_at, i.starts_at, i.created_at) AS at,
            ts_headline('english', left(i.body, 6000), websearch_to_tsquery('english', $2),
                        'StartSel=[[, StopSel=]], MaxWords=28, MinWords=12, MaxFragments=1') AS snippet,
            ts_rank(i.search, websearch_to_tsquery('english', $2)) AS rank
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.archived_at IS NULL
        AND (i.search @@ websearch_to_tsquery('english', $2) OR i.title ILIKE $3 OR i.author ILIKE $3)
        AND ($4::text IS NULL OR i.kind = $4) AND ($5::text IS NULL OR i.scope = $5)
      ORDER BY rank DESC, at DESC NULLS LAST LIMIT $6`,
    [userId, text, like, kind || null, scope || null, n],
  );
  let files = [];
  if (!kind || kind === 'file') {
    files = await q(
      `SELECT 'file' AS type, f.id, 'file' AS kind, 'work' AS scope, f.name AS title,
              coalesce(c.label, 'Upload') AS source, f.created_at AS at,
              ts_headline('english', left(f.text, 6000), websearch_to_tsquery('english', $2),
                          'StartSel=[[, StopSel=]], MaxWords=28, MinWords=12, MaxFragments=1') AS snippet,
              ts_rank(f.search, websearch_to_tsquery('english', $2)) AS rank
         FROM files f LEFT JOIN connectors c ON c.id = f.connector_id
        WHERE f.user_id = $1 AND f.archived_at IS NULL
          AND (f.search @@ websearch_to_tsquery('english', $2) OR f.name ILIKE $3)
        ORDER BY rank DESC, at DESC LIMIT $4`,
      [userId, text, like, n],
    );
  }
  const notes = kind ? [] : await q(
    `SELECT 'todo' AS type, id, 'todo' AS kind, scope, title, 'To-dos' AS source, created_at AS at,
            coalesce(notes,'') AS snippet, 0.05 AS rank
       FROM todos WHERE user_id = $1 AND archived_at IS NULL AND (title ILIKE $2 OR notes ILIKE $2)
       ORDER BY created_at DESC LIMIT $3`,
    [userId, like, n],
  );
  return [...items, ...files, ...notes]
    .sort((a, b) => Number(b.rank) - Number(a.rank) || new Date(b.at) - new Date(a.at))
    .slice(0, n)
    .map(({ rank, ...r }) => ({ ...r, snippet: clip(r.snippet, 300) }));
}

export async function getItem(userId, id) {
  const item = await one(
    `SELECT i.id, i.kind, i.scope, i.title, i.body, i.author, i.occurred_at, i.starts_at, i.ends_at, i.status, i.data,
            i.external_id, c.label AS source, c.slug AS connector
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.id = $2`,
    [userId, id],
  );
  if (!item) throw new HttpError(404, 'Not found.');
  return item;
}

// ---------- today at a glance
export async function glance(user) {
  const tz = user.timezone;
  const [next] = await q(
    `SELECT i.id, i.title, i.starts_at, i.ends_at, i.scope, c.label AS source, i.data->>'location' AS location
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind IN ('event','meeting') AND i.archived_at IS NULL AND i.starts_at > now()
        AND coalesce(i.status,'') NOT IN ('cancelled','declined')
      ORDER BY i.starts_at LIMIT 1`,
    [user.id],
  );
  const counts = await one(
    `SELECT
       (SELECT count(*) FROM flags f JOIN items i ON i.id = f.item_id
         WHERE f.user_id = $1 AND f.kind = 'priority' AND f.resolved_at IS NULL AND i.archived_at IS NULL
           AND coalesce(cc_bool(i.data->>'unread'), true)) AS priority_unread,
       (SELECT count(*) FROM todos WHERE user_id = $1 AND done_at IS NULL AND archived_at IS NULL AND due_at IS NOT NULL
           AND (due_at AT TIME ZONE $2)::date <= (now() AT TIME ZONE $2)::date) AS reminders_due,
       (SELECT count(*) FROM approvals WHERE user_id = $1 AND status = 'pending') AS approvals_pending,
       (SELECT count(*) FROM items WHERE user_id = $1 AND kind IN ('event','meeting') AND archived_at IS NULL
           AND (starts_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date) AS events_today`,
    [user.id, tz],
  );
  return {
    next_meeting: next || null,
    priority_unread: Number(counts.priority_unread),
    reminders_due: Number(counts.reminders_due),
    approvals_pending: Number(counts.approvals_pending),
    events_today: Number(counts.events_today),
  };
}

// ---------- windows
export async function priorityInbox(userId, limit = 15) {
  const flagged = await q(
    `SELECT f.id AS flag_id, f.summary, f.reason, f.draft_reply, f.score, i.id, i.title, i.author, i.occurred_at, i.scope,
            c.label AS source, i.data->>'from_email' AS from_email
       FROM flags f JOIN items i ON i.id = f.item_id JOIN connectors c ON c.id = i.connector_id
      WHERE f.user_id = $1 AND f.kind = 'priority' AND f.resolved_at IS NULL AND i.archived_at IS NULL
      ORDER BY f.score DESC, i.occurred_at DESC LIMIT $2`,
    [userId, lim(limit, 15)],
  );
  if (flagged.length) return { triaged: true, items: flagged };
  // Before the first triage run, show recent unread inbound mail so the window is never empty.
  const recent = await q(
    `SELECT i.id, i.title, i.author, i.occurred_at, i.scope, c.label AS source, left(i.body, 180) AS summary
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'email' AND i.archived_at IS NULL
        AND coalesce(i.data->>'direction','in') = 'in' AND coalesce(cc_bool(i.data->>'unread'), true)
      ORDER BY i.occurred_at DESC NULLS LAST LIMIT $2`,
    [userId, lim(limit, 15)],
  );
  return { triaged: false, items: recent };
}

export async function resolveFlag(userId, flagId) {
  const r = await one('UPDATE flags SET resolved_at = now() WHERE user_id = $1 AND id = $2 RETURNING id', [userId, flagId]);
  if (!r) throw new HttpError(404, 'Not found.');
  return r;
}

export async function calendar(userId, { from, to } = {}) {
  const start = from ? new Date(from) : new Date(Date.now() - 2 * 3600e3);
  const end = to ? new Date(to) : new Date(start.getTime() + 7 * 86400e3);
  if (isNaN(start) || isNaN(end)) throw new HttpError(400, 'Bad date.');
  const events = await q(
    `SELECT i.id, i.title, i.starts_at, i.ends_at, i.scope, i.status, c.label AS source,
            i.data->>'location' AS location, coalesce(cc_bool(i.data->>'all_day'), false) AS all_day,
            i.data->'attendees' AS attendees, i.data->>'family_member' AS family_member
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind IN ('event','meeting') AND i.archived_at IS NULL
        AND i.starts_at < $3 AND coalesce(i.ends_at, i.starts_at + interval '30 minutes') > $2
        AND coalesce(i.status,'') NOT IN ('cancelled','declined')
      ORDER BY i.starts_at LIMIT 300`,
    [userId, start.toISOString(), end.toISOString()],
  );
  const timed = events.filter((e) => !e.all_day);
  for (const e of events) e.conflicts_with = [];
  for (let a = 0; a < timed.length; a++) {
    const ea = timed[a];
    const aEnd = new Date(ea.ends_at || new Date(ea.starts_at).getTime() + 30 * 60e3);
    for (let b = a + 1; b < timed.length; b++) {
      const eb = timed[b];
      if (new Date(eb.starts_at) >= aEnd) break;
      ea.conflicts_with.push(eb.id);
      eb.conflicts_with.push(ea.id);
    }
  }
  return events;
}

export async function listTodos(userId, { includeDone = false, limit = 50 } = {}) {
  return q(
    `SELECT t.id, t.title, t.notes, t.due_at, t.done_at, t.source, t.scope, t.item_id, i.title AS from_title, i.kind AS from_kind
       FROM todos t LEFT JOIN items i ON i.id = t.item_id AND i.user_id = t.user_id
      WHERE t.user_id = $1 AND t.archived_at IS NULL AND ($2::boolean OR t.done_at IS NULL OR t.done_at > now() - interval '1 day')
      ORDER BY (t.done_at IS NOT NULL), t.due_at NULLS LAST, t.created_at DESC LIMIT $3`,
    [userId, includeDone, lim(limit, 50, 200)],
  );
}

export async function addTodo(userId, { title, notes, due_at, scope = 'work', source = 'user', item_id = null }, actor = ['user', userId]) {
  title = String(title || '').trim().slice(0, 300);
  if (!title) throw new HttpError(400, 'A to-do needs a title.');
  let due = null;
  if (due_at) {
    due = new Date(due_at);
    if (isNaN(due)) throw new HttpError(400, 'Bad due date.');
  }
  if (item_id) await getItem(userId, item_id); // must be this user's item
  const row = await one(
    `INSERT INTO todos (user_id, title, notes, due_at, scope, source, item_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, item_id, title) WHERE item_id IS NOT NULL DO NOTHING
     RETURNING id, title, notes, due_at, done_at, source, scope, item_id`,
    [userId, title, notes ? String(notes).slice(0, 4000) : null, due ? due.toISOString() : null, scope === 'personal' ? 'personal' : 'work', source, item_id],
  );
  if (!row) return { duplicate: true, message: 'That to-do is already on the list.' };
  await log(userId, actor[0], actor[1], 'todo_added', { todo_id: row.id, source });
  return row;
}

export async function updateTodo(userId, id, { done, title, due_at, notes }) {
  const t = await one('SELECT id FROM todos WHERE user_id = $1 AND id = $2', [userId, id]);
  if (!t) throw new HttpError(404, 'Not found.');
  let clearDue = false;
  let newDue = null;
  if (due_at === '' || due_at === null) clearDue = true;
  else if (due_at !== undefined) {
    const d = new Date(due_at);
    if (isNaN(d)) throw new HttpError(400, 'Bad due date.');
    newDue = d.toISOString();
  }
  const row = await one(
    `UPDATE todos SET
       done_at = CASE WHEN $3::boolean IS NULL THEN done_at WHEN $3::boolean THEN coalesce(done_at, now()) ELSE NULL END,
       title = coalesce($4::text, title),
       due_at = CASE WHEN $5::boolean THEN NULL ELSE coalesce($6::timestamptz, due_at) END,
       notes = coalesce($7::text, notes)
     WHERE user_id = $1 AND id = $2 RETURNING id, title, notes, due_at, done_at, source, scope, item_id`,
    [userId, id, done == null ? null : !!done, title ? String(title).slice(0, 300) : null, clearDue, newDue, notes ?? null],
  );
  return row;
}

export async function archiveTodo(userId, id) {
  const r = await one('UPDATE todos SET archived_at = now() WHERE user_id = $1 AND id = $2 RETURNING id', [userId, id]);
  if (!r) throw new HttpError(404, 'Not found.');
  return r;
}

export async function meetings(userId) {
  const recent = await q(
    `SELECT i.id, i.title, i.starts_at, i.occurred_at, i.scope, c.label AS source, left(i.body, 400) AS summary
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'meeting' AND i.archived_at IS NULL
        AND coalesce(i.starts_at, i.occurred_at) > now() - interval '21 days' AND coalesce(i.starts_at, i.occurred_at) <= now()
      ORDER BY coalesce(i.starts_at, i.occurred_at) DESC LIMIT 10`,
    [userId],
  );
  const ids = recent.map((m) => m.id);
  const actions = ids.length
    ? await q(
        `SELECT id, title, due_at, done_at, item_id FROM todos
          WHERE user_id = $1 AND item_id = ANY($2::bigint[]) AND archived_at IS NULL ORDER BY done_at NULLS FIRST, due_at NULLS LAST`,
        [userId, ids],
      )
    : [];
  return recent.map((m) => ({ ...m, action_items: actions.filter((a) => String(a.item_id) === String(m.id)) }));
}

export async function waitingOn(userId, { days = 2 } = {}) {
  return q(
    `SELECT o.id, o.title, o.occurred_at, o.scope, c.label AS source, o.data->'to' AS to,
            floor(extract(epoch FROM now() - o.occurred_at) / 86400)::int AS days_waiting
       FROM items o JOIN connectors c ON c.id = o.connector_id
      WHERE o.user_id = $1 AND o.kind = 'email' AND o.archived_at IS NULL AND o.data->>'direction' = 'out'
        AND o.occurred_at < now() - make_interval(days => $2) AND o.occurred_at > now() - interval '30 days'
        AND coalesce(cc_bool(o.data->>'expects_reply'), true)
        AND NOT EXISTS (
          SELECT 1 FROM items r WHERE r.user_id = o.user_id AND r.kind = 'email'
             AND r.data->>'thread_id' = o.data->>'thread_id' AND coalesce(r.data->>'direction','in') = 'in'
             AND r.occurred_at > o.occurred_at)
      ORDER BY o.occurred_at LIMIT 25`,
    [userId, days],
  );
}

export async function keyAccounts(user) {
  const names = (user.settings && user.settings.key_accounts) || [];
  const notes = await q(
    `SELECT i.id, i.title, i.body, i.status, i.occurred_at, i.data, c.label AS source
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'account' AND i.archived_at IS NULL
      ORDER BY i.occurred_at DESC NULLS LAST LIMIT 100`,
    [user.id],
  );
  const byName = new Map();
  for (const n of notes) {
    const key = (n.data && n.data.account) || n.title;
    if (!byName.has(key)) byName.set(key, n);
  }
  const all = [...new Set([...names, ...byName.keys()])];
  return all.map((name) => {
    const n = byName.get(name);
    return { name, status: n ? n.status : null, note: n ? clip(n.body, 400) : null, updated_at: n ? n.occurred_at : null, source: n ? n.source : null };
  });
}

export async function metrics(userId) {
  const rows = await q(
    `SELECT i.data->>'name' AS name, i.data->>'unit' AS unit, cc_num(i.data->>'value') AS value,
            coalesce(i.occurred_at, i.created_at) AS at, i.data->>'group' AS grp, c.label AS source
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'metric' AND i.archived_at IS NULL AND i.data ? 'name'
        AND coalesce(i.occurred_at, i.created_at) > now() - interval '120 days'
      ORDER BY at`,
    [userId],
  );
  const series = new Map();
  for (const r of rows) {
    if (!series.has(r.name)) series.set(r.name, { name: r.name, unit: r.unit, group: r.grp, source: r.source, points: [] });
    series.get(r.name).points.push({ at: r.at, value: Number(r.value) });
  }
  return [...series.values()];
}

export async function family(userId) {
  return q(
    `SELECT i.id, i.kind, i.title, i.starts_at, i.ends_at, i.occurred_at, c.label AS source,
            i.data->>'family_member' AS family_member, i.data->>'category' AS category, left(i.body, 200) AS summary
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.scope = 'personal' AND i.archived_at IS NULL
        AND i.kind IN ('event','travel','note','reminder','home')
        AND coalesce(i.ends_at, i.starts_at, i.occurred_at, i.created_at) > now() - interval '1 day'
      ORDER BY coalesce(i.starts_at, i.occurred_at) LIMIT 25`,
    [userId],
  );
}

// All conversations in one place: email (work + personal), texts, Teams/chat messages and voicemail.
const MESSAGE_KINDS = ['email', 'message', 'voicemail'];
export async function messages(userId, { kind, scope, unread, limit = 40 } = {}) {
  const kinds = kind && MESSAGE_KINDS.includes(kind) ? [kind] : MESSAGE_KINDS;
  return q(
    `SELECT i.id, i.kind, i.title, i.author, i.scope, i.occurred_at, c.label AS source, left(i.body, 240) AS preview,
            coalesce(i.data->>'direction','in') AS direction, coalesce(i.data->>'unread','false') = 'true' AS unread,
            i.data->>'channel' AS channel, i.data->>'from_email' AS from_email, i.data->'to' AS to,
            f.id AS flag_id, f.summary AS flag_summary
       FROM items i JOIN connectors c ON c.id = i.connector_id
       LEFT JOIN flags f ON f.item_id = i.id AND f.user_id = i.user_id AND f.kind = 'priority' AND f.resolved_at IS NULL
      WHERE i.user_id = $1 AND i.kind = ANY($2::text[]) AND i.archived_at IS NULL
        AND ($3::text IS NULL OR i.scope = $3) AND (NOT $4::boolean OR coalesce(i.data->>'unread','false') = 'true')
      ORDER BY coalesce(i.occurred_at, i.created_at) DESC LIMIT $5`,
    [userId, kinds, scope === 'work' || scope === 'personal' ? scope : null, !!unread, lim(limit, 40, 200)],
  );
}

export async function contacts(userId, { query, limit = 100 } = {}) {
  const like = query ? `%${String(query).replace(/[%_\\]/g, (c) => '\\' + c)}%` : null;
  return q(
    `SELECT i.id, i.title AS name, i.scope, c.label AS source, i.data->>'email' AS email, i.data->>'phone' AS phone,
            i.data->>'company' AS company, i.data->'tags' AS tags, i.data->>'last_interaction_at' AS last_interaction_at
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'contact' AND i.archived_at IS NULL
        AND ($2::text IS NULL OR i.title ILIKE $2 OR i.data->>'email' ILIKE $2 OR i.data->>'company' ILIKE $2)
      ORDER BY i.title LIMIT $3`,
    [userId, like, lim(limit, 100, 500)],
  );
}

export async function listFiles(userId, limit = 30) {
  return q(
    `SELECT f.id, f.name, f.mime, f.size, f.extract_status, f.created_at, coalesce(c.label, 'Upload') AS source
       FROM files f LEFT JOIN connectors c ON c.id = f.connector_id
      WHERE f.user_id = $1 AND f.archived_at IS NULL ORDER BY f.created_at DESC LIMIT $2`,
    [userId, lim(limit, 30, 200)],
  );
}

export async function readFileText(userId, id, maxChars = 50000) {
  const f = await one('SELECT id, name, mime, size, extract_status, text, created_at FROM files WHERE user_id = $1 AND id = $2 AND archived_at IS NULL', [userId, id]);
  if (!f) throw new HttpError(404, 'Not found.');
  return { ...f, text: clip(f.text, maxChars) };
}

export async function inventory(userId) {
  return q(
    `SELECT DISTINCT ON (i.data->>'sku', i.data->>'location')
            i.id, i.data->>'sku' AS sku, i.title AS item, i.data->>'location' AS location, i.data->>'brand' AS brand,
            cc_num(i.data->>'on_hand') AS on_hand, i.data->>'unit' AS unit, cc_num(i.data->>'reorder_point') AS reorder_point,
            i.data->>'oldest_lot_date' AS oldest_lot_date, coalesce(i.occurred_at, i.updated_at) AS as_of, c.label AS source
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'inventory' AND i.archived_at IS NULL
      ORDER BY i.data->>'sku', i.data->>'location', coalesce(i.occurred_at, i.updated_at) DESC
      LIMIT 500`,
    [userId],
  );
}

export async function deductions(userId) {
  return q(
    `SELECT i.id, i.title, i.status, cc_num(i.data->>'amount') AS amount, i.data->>'retailer' AS retailer,
            i.data->>'invoice' AS invoice, i.data->>'reason_code' AS reason_code, i.data->>'recommendation' AS recommendation,
            i.occurred_at, c.label AS source
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'deduction' AND i.archived_at IS NULL AND coalesce(i.status,'open') <> 'closed'
      ORDER BY cc_num(i.data->>'amount') DESC NULLS LAST LIMIT 100`,
    [userId],
  );
}

export async function latestBrief(userId, kind = 'morning') {
  return one(
    'SELECT id, kind, for_date::text AS for_date, spoken, content, based_on, model, created_at FROM briefs WHERE user_id = $1 AND kind = $2 ORDER BY briefs.for_date DESC LIMIT 1',
    [userId, kind],
  );
}

export async function briefFor(userId, kind, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'Date must be YYYY-MM-DD.');
  return one('SELECT id, kind, for_date::text AS for_date, spoken, content, based_on, model, created_at FROM briefs WHERE user_id = $1 AND kind = $2 AND for_date = $3::date', [userId, kind, date]);
}

// ---------- written back by Claude (through the MCP) or by agents
const BRIEF_KINDS = ['morning', 'weekly', 'sales_weekly'];

export async function saveBrief(user, { kind = 'morning', spoken = '', markdown, date, based_on_ids = [] }, actor = ['mcp', user.id]) {
  if (!BRIEF_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${BRIEF_KINDS.join(', ')}`);
  const content = String(markdown || '').trim();
  if (!content) throw new HttpError(400, 'The brief needs content (markdown).');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new HttpError(400, 'date must be YYYY-MM-DD.');
  const ids = (Array.isArray(based_on_ids) ? based_on_ids : []).map(Number).filter(Number.isSafeInteger).slice(0, 500);
  const owned = ids.length ? (await q('SELECT id FROM items WHERE user_id = $1 AND id = ANY($2::bigint[])', [user.id, ids])).map((r) => Number(r.id)) : [];
  const row = await one(
    `INSERT INTO briefs (user_id, kind, for_date, spoken, content, based_on, model)
     VALUES ($1, $2, coalesce($3::date, (now() AT TIME ZONE $4)::date), $5, $6, $7, $8)
     ON CONFLICT (user_id, kind, for_date) DO UPDATE SET spoken = EXCLUDED.spoken, content = EXCLUDED.content,
       based_on = EXCLUDED.based_on, model = EXCLUDED.model, created_at = now()
     RETURNING id, kind, for_date::text AS for_date`,
    [user.id, kind, date || null, user.timezone, String(spoken).slice(0, 2000), content.slice(0, 100000),
      JSON.stringify({ items: owned }), actor[0] === 'agent' ? 'agent' : 'claude (mcp)'],
  );
  await log(user.id, actor[0], actor[1], 'brief_saved', { brief_id: row.id, kind, items: owned.length });
  return row;
}

export async function untriagedEmails(userId, limit = 25) {
  return q(
    `SELECT i.id, i.title, i.author, i.data->>'from_email' AS from_email, i.occurred_at, i.scope, c.label AS source, left(i.body, 3000) AS body
       FROM items i JOIN connectors c ON c.id = i.connector_id
      WHERE i.user_id = $1 AND i.kind = 'email' AND i.triaged_at IS NULL AND i.archived_at IS NULL
        AND coalesce(i.data->>'direction','in') = 'in' AND coalesce(i.occurred_at, i.created_at) > now() - interval '7 days'
      ORDER BY i.occurred_at DESC NULLS LAST LIMIT $2`,
    [userId, lim(limit, 25, 50)],
  );
}

export async function markTriaged(userId, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isSafeInteger);
  if (!list.length) return { marked: 0 };
  const rows = await q('UPDATE items SET triaged_at = now() WHERE user_id = $1 AND id = ANY($2::bigint[]) RETURNING id', [userId, list]);
  return { marked: rows.length };
}

export async function flagItem(userId, { item_id, summary, reason, draft_reply, score = 70 }, actor = ['mcp', userId]) {
  const it = await getItem(userId, item_id); // must be this user's item
  const s = String(summary || '').trim();
  if (!s) throw new HttpError(400, 'A flag needs a one-line summary.');
  const row = await one(
    `INSERT INTO flags (user_id, item_id, kind, summary, reason, draft_reply, score, model) VALUES ($1,$2,'priority',$3,$4,$5,$6,'claude (mcp)')
     ON CONFLICT (user_id, item_id, kind) DO UPDATE SET summary = EXCLUDED.summary, reason = EXCLUDED.reason,
       draft_reply = EXCLUDED.draft_reply, score = EXCLUDED.score, resolved_at = NULL
     RETURNING id`,
    [userId, it.id, s.slice(0, 300), reason ? String(reason).slice(0, 300) : null, draft_reply ? String(draft_reply).slice(0, 8000) : null,
      Math.max(0, Math.min(100, parseInt(score, 10) || 70))],
  );
  await q('UPDATE items SET triaged_at = now() WHERE user_id = $1 AND id = $2', [userId, it.id]);
  await log(userId, actor[0], actor[1], 'email_flagged', { flag_id: row.id, item_id: it.id });
  return { flag_id: row.id, item_id: it.id };
}

export async function usage(userId) {
  return q(
    `SELECT actor_type, action, count(*)::int AS n FROM activity_log
      WHERE user_id = $1 AND created_at > now() - interval '30 days' AND actor_type IN ('mcp','agent')
      GROUP BY actor_type, action ORDER BY n DESC`,
    [userId],
  );
}

export async function rollout(orgId) {
  const systems = await q(
    `SELECT id, name, category, brand, connection_path, connector_status, next_step, pilot, wave, people, owner, status
       FROM catalog_systems WHERE org_id = $1 ORDER BY wave, cardinality(people) DESC, sort`,
    [orgId],
  );
  const pilots = await q('SELECT id, name, who, systems, what, path, success, owner, target_date::text AS target_date, status FROM pilots WHERE org_id = $1 ORDER BY name', [orgId]);
  return { systems, pilots };
}

// ---------- approvals
const IN_APP = new Set(['merge_contacts', 'archive_contacts', 'archive_items']);
export const ACTION_TYPES = ['send_email', 'reply_email', 'accept_event', 'decline_event', 'create_event', 'merge_contacts', 'archive_contacts', 'archive_items', 'other'];

export async function listApprovals(userId, status = 'pending', limit = 50) {
  return q(
    `SELECT a.id, a.action_type, a.title, a.detail, a.payload, a.item_id, a.requested_by, a.status, a.result, a.created_at, a.decided_at,
            c.label AS connector
       FROM approvals a LEFT JOIN connectors c ON c.id = a.connector_id
      WHERE a.user_id = $1 AND ($2::text = 'all' OR a.status = $2)
      ORDER BY a.created_at DESC LIMIT $3`,
    [userId, status, lim(limit, 50, 200)],
  );
}

export async function createApproval(user, { action_type, title, detail, payload = {}, item_id = null }, requestedBy) {
  if (!ACTION_TYPES.includes(action_type)) throw new HttpError(400, `Unknown action type. Use one of: ${ACTION_TYPES.join(', ')}`);
  title = String(title || '').trim().slice(0, 300);
  if (!title) throw new HttpError(400, 'An approval needs a title.');
  let connectorId = null;
  if (item_id) {
    const it = await one('SELECT id, connector_id FROM items WHERE user_id = $1 AND id = $2', [user.id, item_id]);
    if (!it) throw new HttpError(404, 'That item was not found.');
    connectorId = it.connector_id;
  }
  if (payload.connector) {
    const c = await one('SELECT id FROM connectors WHERE user_id = $1 AND slug = $2', [user.id, String(payload.connector)]);
    if (c) connectorId = c.id;
  }
  // Contact cleanup must point only at this user's contacts.
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'payload must be an object.');
  for (const k of ['merge_ids', 'contact_ids', 'item_ids']) if (payload[k] != null && !Array.isArray(payload[k])) throw new HttpError(400, `${k} must be a list.`);
  if (action_type === 'merge_contacts' && (!payload.keep_id || !(payload.merge_ids || []).length)) throw new HttpError(400, 'A merge needs keep_id and at least one merge_ids entry.');
  if (action_type === 'archive_contacts' && !(payload.contact_ids || []).length) throw new HttpError(400, 'List the contact_ids to archive.');
  const ids = [...(payload.merge_ids || []), ...(payload.contact_ids || []), ...(payload.item_ids || []), ...(payload.keep_id ? [payload.keep_id] : [])].map(Number);
  if (ids.some((n) => !Number.isSafeInteger(n))) throw new HttpError(400, 'Record ids must be numbers.');
  if (ids.length) {
    const owned = await q('SELECT id FROM items WHERE user_id = $1 AND id = ANY($2::bigint[])', [user.id, ids]);
    if (owned.length !== new Set(ids).size) throw new HttpError(400, 'Some of those records were not found.');
  }
  const row = await one(
    `INSERT INTO approvals (user_id, action_type, title, detail, payload, item_id, connector_id, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, action_type, title, status, created_at`,
    [user.id, action_type, title, detail ? String(detail).slice(0, 20000) : null, JSON.stringify(payload), item_id, connectorId, requestedBy],
  );
  const actorType = { agent: 'agent', user: 'user', mcp: 'mcp', cron: 'system' }[requestedBy] || 'claude';
  await log(user.id, actorType, requestedBy, 'approval_requested', { approval_id: row.id, action_type });
  const auto = (user.settings && user.settings.auto_approve) || [];
  if (auto.includes(action_type)) return decideApproval(user.id, row.id, 'approve', 'auto');
  return row;
}

export async function decideApproval(userId, id, decision, actor = 'user') {
  const a = await one('SELECT * FROM approvals WHERE user_id = $1 AND id = $2', [userId, id]);
  if (!a) throw new HttpError(404, 'Not found.');
  if (a.status !== 'pending') throw new HttpError(409, `Already ${a.status}.`);
  if (decision === 'reject') {
    const r = await one(`UPDATE approvals SET status = 'rejected', decided_at = now() WHERE id = $1 RETURNING id, status`, [id]);
    await log(userId, actor === 'auto' ? 'system' : 'user', userId, 'approval_rejected', { approval_id: id });
    return r;
  }
  if (decision !== 'approve') throw new HttpError(400, 'Decision must be approve or reject.');
  let status = 'approved';
  let result = null;
  if (IN_APP.has(a.action_type)) {
    // Archive, never delete.
    const p = a.payload || {};
    const targets = ((a.action_type === 'merge_contacts' ? p.merge_ids : p.contact_ids || p.item_ids) || []).map(Number);
    const merged = await q(
      `UPDATE items SET archived_at = now(), updated_at = now(),
              data = data || jsonb_build_object('archived_reason', $3::text, 'merged_into', $4::bigint)
        WHERE user_id = $1 AND id = ANY($2::bigint[]) RETURNING id`,
      [userId, targets, a.action_type, a.action_type === 'merge_contacts' ? Number(p.keep_id) : null],
    );
    if (a.action_type === 'merge_contacts' && p.keep_id && p.merged_fields) {
      await q(`UPDATE items SET data = data || $3::jsonb, updated_at = now() WHERE user_id = $1 AND id = $2`, [userId, Number(p.keep_id), JSON.stringify(p.merged_fields)]);
    }
    status = 'done';
    result = `Archived ${merged.length} record(s).`;
  } else {
    result = 'Approved. Waiting for the agent that owns this account to carry it out.';
  }
  const r = await one(
    `UPDATE approvals SET status = $2, decided_at = now(), executed_at = CASE WHEN $2 = 'done' THEN now() END, result = $3
      WHERE id = $1 RETURNING id, status, result`,
    [id, status, result],
  );
  await log(userId, actor === 'auto' ? 'system' : 'user', userId, 'approval_approved', { approval_id: id, action_type: a.action_type });
  return r;
}
