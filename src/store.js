// Each person's data is ONE encrypted file in the repo: users/<username>/data.enc (sealed with their data key).
// Agents can't open it. They drop encrypted notes into users/<username>/inbox/, locked with the person's public key;
// the next time the person (or Claude on their behalf) opens their data, the inbox is merged in and emptied.
import crypto from 'node:crypto';
import * as repo from './repo.js';
import { sealData, openData, sealForOwner, openAsOwner, sealForAgent, openForAgent } from './crypto.js';
import { Conflict } from './repo.js';

const MAX_ITEMS = 6000;
const MAX_ACTIVITY = 400;
const dataPath = (u) => `users/${u}/data.enc`;
const inboxDir = (u) => `users/${u}/inbox`;

function empty() {
  return { version: 1, next_id: 1, items: [], files: [], todos: [], approvals: [], flags: [], briefs: [], activity: [], agent_secrets: {} };
}

export const nextId = (d) => d.next_id++;
const now = () => new Date().toISOString();

export function logActivity(d, actor, action, detail = {}) {
  d.activity.unshift({ at: now(), actor, action, detail });
  if (d.activity.length > MAX_ACTIVITY) d.activity.length = MAX_ACTIVITY;
}

// ---------------------------------------------------------------- applying agent notes
export function upsertItems(d, connector, items) {
  let inserted = 0;
  let updated = 0;
  for (const it of items) {
    const cur = d.items.find((x) => x.connector === connector && x.external_id === it.external_id);
    if (cur) {
      const bodyChanged = cur.body !== it.body;
      Object.assign(cur, it, { id: cur.id, connector, created_at: cur.created_at, updated_at: now() });
      if (bodyChanged) cur.triaged_at = null;
      if (it.archived && !cur.archived_at) cur.archived_at = now();
      updated++;
    } else {
      d.items.push({ ...it, id: nextId(d), connector, triaged_at: null, archived_at: it.archived ? now() : null, created_at: now(), updated_at: now() });
      inserted++;
    }
  }
  return { inserted, updated };
}

// Meeting sources that already list action items: turn the person's own items into to-dos.
export function meetingTodos(d, firstName) {
  for (const m of d.items) {
    if (m.kind !== 'meeting' || m.actions_done || !Array.isArray(m.data && m.data.action_items)) continue;
    for (const a of m.data.action_items) {
      const title = typeof a === 'string' ? a : a && (a.title || a.text);
      const owner = a && typeof a === 'object' && a.owner ? String(a.owner).toLowerCase() : '';
      if (!title || (owner && !owner.includes(firstName) && owner !== 'me')) continue;
      if (d.todos.some((t) => t.item_id === m.id && t.title === title)) continue;
      const due = a && typeof a === 'object' && a.due && !isNaN(new Date(a.due)) ? new Date(a.due).toISOString() : null;
      d.todos.push({ id: nextId(d), title: String(title).slice(0, 300), notes: null, due_at: due, done_at: null, source: 'meeting', item_id: m.id, scope: m.scope, archived_at: null, created_at: now() });
    }
    m.actions_done = true;
  }
}

// Reminders from a source (Apple Reminders, a calendar) are mirrored onto the one to-do list, one to-do per reminder.
// The source's later changes to the title or due date carry over; the person's own edits stay until the source
// changes that field again. A reminder marked done or archived at the source closes or archives its to-do.
const REMINDER_DONE = /^(done|complete|completed|closed)$/i;
const reminderDue = (r) => {
  const v = r.starts_at || r.data?.due_at || r.data?.due || null;
  const t = v ? new Date(v) : null;
  return t && !isNaN(t) ? t.toISOString() : null;
};
export function reminderTodos(d) {
  let changed = 0;
  for (const r of d.items) {
    if (r.kind !== 'reminder') continue;
    const done = REMINDER_DONE.test(String(r.status || '')) || r.data?.completed === true;
    const title = String(r.title || 'Reminder').slice(0, 300);
    const due = reminderDue(r);
    const t = d.todos.find((x) => x.item_id === r.id && x.source === 'reminder');
    if (!t) {
      if (r.archived_at || done) continue;
      d.todos.push({ id: nextId(d), title, notes: null, due_at: due, done_at: null, source: 'reminder', connector: r.connector || null, item_id: r.id, scope: r.scope === 'personal' ? 'personal' : 'work', archived_at: null, created_at: now(), synced: { title, due_at: due } });
      changed++;
      continue;
    }
    const was = JSON.stringify(t);
    const synced = t.synced || {};
    if (synced.title !== title) t.title = title;
    if (synced.due_at !== due) t.due_at = due;
    t.synced = { title, due_at: due };
    if (done && !t.done_at) t.done_at = now();
    if (r.archived_at && !t.archived_at) t.archived_at = now();
    if (JSON.stringify(t) !== was) changed++;
  }
  return changed;
}

function applyNote(d, note, firstName) {
  switch (note.type) {
    case 'items': {
      const r = upsertItems(d, note.connector, note.items || []);
      logActivity(d, 'agent', 'push_items', { connector: note.connector, ...r });
      meetingTodos(d, firstName);
      break;
    }
    case 'file':
      if (!d.files.some((f) => f.sha256 === note.file.sha256 && !f.archived_at)) {
        d.files.push({ ...note.file, id: nextId(d), archived_at: null });
        logActivity(d, 'agent', 'file_stored', { connector: note.file.connector, name: note.file.name });
      }
      break;
    case 'approval':
      d.approvals.push({ ...note.approval, id: nextId(d), status: 'pending', created_at: note.at || now() });
      logActivity(d, 'agent', 'approval_requested', { action_type: note.approval.action_type });
      break;
    case 'brief':
      putBrief(d, note.brief, 'agent');
      break;
    case 'action_result': {
      const a = d.approvals.find((x) => x.id === note.id && x.status === 'approved');
      if (a) Object.assign(a, { status: note.ok === false ? 'failed' : 'done', executed_at: note.at || now(), result: note.detail || (note.ok === false ? 'Failed' : 'Done') });
      logActivity(d, 'agent', 'action_executed', { approval_id: note.id, ok: note.ok !== false });
      break;
    }
    default:
      break;
  }
}

export function putBrief(d, b, by) {
  const i = d.briefs.findIndex((x) => x.kind === b.kind && x.for_date === b.for_date);
  const row = { id: i >= 0 ? d.briefs[i].id : nextId(d), ...b, by, created_at: now() };
  if (i >= 0) d.briefs[i] = row;
  else d.briefs.push(row);
  d.briefs.sort((a, c) => (a.for_date < c.for_date ? 1 : -1));
  if (d.briefs.length > 120) d.briefs.length = 120;
  return row;
}

function trim(d) {
  if (d.items.length <= MAX_ITEMS) return;
  // Keep the newest; contacts, accounts and future events are kept regardless.
  const keep = (x) => ['contact', 'account', 'inventory'].includes(x.kind) || (x.starts_at && new Date(x.starts_at) > new Date());
  const rest = d.items.filter((x) => !keep(x)).sort((a, b) => new Date(b.occurred_at || b.created_at) - new Date(a.occurred_at || a.created_at));
  const drop = new Set(rest.slice(Math.max(0, MAX_ITEMS - (d.items.length - rest.length))).map((x) => x.id));
  d.items = d.items.filter((x) => !drop.has(x.id));
}

// ---------------------------------------------------------------- load / change
async function readData(acct) {
  const r = await repo.get(dataPath(acct.user.username));
  const d = r ? JSON.parse(openData(acct.keys, r.buf).toString('utf8')) : empty();
  for (const k of Object.keys(empty())) if (d[k] === undefined) d[k] = empty()[k];
  return { d, sha: r ? r.sha : null };
}

async function readInbox(acct) {
  const names = (await repo.list(inboxDir(acct.user.username))).filter((n) => n.endsWith('.enc')).sort().slice(0, 100);
  const notes = [];
  for (const n of names) {
    const p = `${inboxDir(acct.user.username)}/${n}`;
    const r = await repo.get(p);
    if (!r) continue;
    try {
      notes.push({ path: p, sha: r.sha, note: JSON.parse(openAsOwner(acct.keys, r.buf).toString('utf8')) });
    } catch {
      notes.push({ path: p, sha: r.sha, note: null }); // unreadable: drop it
    }
  }
  return notes;
}

async function write(acct, d, sha) {
  trim(d);
  return repo.put(dataPath(acct.user.username), sealData(acct.keys, Buffer.from(JSON.stringify(d))), sha);
}

const cache = new Map(); // username -> { at, promise }

// Read the person's data (merging any agent notes first). Results are reused for 2 seconds.
export function load(acct) {
  const u = acct.user.username;
  const c = cache.get(u);
  if (c && Date.now() - c.at < 2000) return c.promise.then((d) => structuredClone(d));
  const promise = change(acct, () => undefined).then((r) => r.data);
  cache.set(u, { at: Date.now(), promise });
  promise.catch(() => cache.delete(u));
  return promise.then((d) => structuredClone(d));
}

// Change the person's data: fn(d) mutates d and returns a result (return undefined with no changes to skip writing).
export async function change(acct, fn) {
  const u = acct.user.username;
  const first = acct.user.name.split(' ')[0].toLowerCase();
  for (let attempt = 0; attempt < 5; attempt++) {
    const { d, sha } = await readData(acct);
    const notes = await readInbox(acct);
    for (const n of notes) if (n.note) applyNote(d, n.note, first);
    const mirrored = reminderTodos(d);
    const before = JSON.stringify(d);
    const result = await fn(d);
    reminderTodos(d);
    const dirty = notes.length || mirrored || JSON.stringify(d) !== before;
    if (!dirty) return { data: d, result };
    try {
      await write(acct, d, sha);
    } catch (e) {
      if (e instanceof Conflict && attempt < 4) continue;
      throw e;
    }
    cache.set(u, { at: Date.now(), promise: Promise.resolve(d) });
    for (const n of notes) await repo.del(n.path, n.sha).catch(() => {});
    return { data: d, result };
  }
  throw new Error('Could not save after several tries; please retry.');
}

// ---------------------------------------------------------------- agents (no keys)
export async function dropNote(user, note) {
  if (!user.keyring) {
    const e = new Error(`${user.name} needs to sign in once before agents can send data (that's when their encryption keys are made).`);
    e.status = 409;
    throw e;
  }
  const name = `${Date.now().toString().padStart(15, '0')}-${crypto.randomBytes(6).toString('hex')}.enc`;
  await repo.put(`${inboxDir(user.username)}/${name}`, sealForOwner(user.keyring.public_key, Buffer.from(JSON.stringify({ ...note, at: now() }))), null);
  cache.delete(user.username);
}

// Outbox: approved actions for one agent, readable only with that agent's key.
const outboxPath = (u, hash) => `users/${u}/outbox/${hash}.enc`;

export async function addToOutbox(username, agentHash, secret, action) {
  for (let i = 0; i < 4; i++) {
    const r = await repo.get(outboxPath(username, agentHash));
    const list = r ? JSON.parse(openForAgent(secret, r.buf).toString('utf8')) : [];
    if (list.some((a) => a.id === action.id)) return;
    list.push(action);
    try {
      await repo.put(outboxPath(username, agentHash), sealForAgent(secret, Buffer.from(JSON.stringify(list))), r ? r.sha : null);
      return;
    } catch (e) {
      if (!(e instanceof Conflict) || i === 3) throw e;
    }
  }
}

export async function readOutbox(username, agentHash, secret) {
  const r = await repo.get(outboxPath(username, agentHash));
  return r ? { list: JSON.parse(openForAgent(secret, r.buf).toString('utf8')), sha: r.sha } : { list: [], sha: null };
}

export async function removeFromOutbox(username, agentHash, secret, id) {
  for (let i = 0; i < 4; i++) {
    const { list, sha } = await readOutbox(username, agentHash, secret);
    if (!list.some((a) => a.id === id)) return false;
    const next = list.filter((a) => a.id !== id);
    try {
      if (next.length) await repo.put(outboxPath(username, agentHash), sealForAgent(secret, Buffer.from(JSON.stringify(next))), sha);
      else await repo.del(outboxPath(username, agentHash), sha);
      return true;
    } catch (e) {
      if (!(e instanceof Conflict) || i === 3) throw e;
    }
  }
  return false;
}

// ---------------------------------------------------------------- file bytes
const filePath = (u, name) => `users/${u}/files/${name}`;
export async function putFileBytes(username, sealed) {
  const name = `${crypto.randomUUID()}.enc`;
  await repo.put(filePath(username, name), sealed, null);
  return name;
}
export async function getFileBytes(username, name) {
  const r = await repo.get(filePath(username, name));
  if (!r) throw new Error('File bytes missing');
  return r.buf;
}
