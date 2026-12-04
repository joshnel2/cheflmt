// Agent pushes and file uploads. Agents never hold anyone's password: what they send is locked with the
// person's public key and dropped in their inbox, to be merged the next time the person or Claude opens their data.
import crypto from 'node:crypto';
import { HttpError } from './http.js';
import { updateProfile } from './accounts.js';
import { validateFile, extractLocal } from './extract.js';
import { change, logActivity, nextId, dropNote, putFileBytes, readOutbox, removeFromOutbox } from './store.js';
import { sealData, sealForOwner } from './crypto.js';
import { checkApproval } from './data.js';

export const KINDS = ['email', 'event', 'meeting', 'contact', 'message', 'metric', 'account', 'inventory', 'deduction', 'sales', 'note', 'doc', 'travel', 'reminder', 'home', 'voicemail', 'news', 'project', 'decision', 'linkedin'];
const MAX_ITEMS = 500;

const clean = (s, n) => (s == null ? null : String(s).replace(/\u0000/g, '').slice(0, n));
function date(v, field, n) {
  if (v == null || v === '') return null;
  const d = new Date(v);
  if (isNaN(d)) throw new HttpError(400, `Item ${n}: ${field} is not a valid date: ${String(v).slice(0, 40)}`);
  return d.toISOString();
}

function connectorFor(agent, slug) {
  const c = (agent.user.connectors || []).find((x) => x.slug === String(slug || ''));
  if (!c) throw new HttpError(404, `No source "${slug}" for this person. Add it in Settings first.`);
  if (!agent.slugs.includes(c.slug)) throw new HttpError(403, `This key is not allowed to write to "${slug}".`);
  return c;
}

// The status a person (or Claude) sees for a source: a "healthy" source that has gone quiet for two days shows as an error.
const QUIET_MS = 48 * 3600e3;
export function connectorView(c) {
  const quiet = c.status === 'healthy' && c.last_push_at && Date.now() - new Date(c.last_push_at) > QUIET_MS;
  return { ...c, status: quiet ? 'error' : c.status, last_error: c.last_error || (quiet ? 'No data in 48 hours' : null), items: c.push_count || 0 };
}

// Where an agent got to in its source (a sync token, a last-seen id or date) so it can resume after a restart. It is
// stored in the person's profile, so it must never be a secret.
const CURSOR_MAX = 500;
export function cleanCursor(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, 'cursor must be a string.');
  const s = String(v).replace(/\u0000/g, '');
  if (s.length > CURSOR_MAX) throw new HttpError(400, `cursor is at most ${CURSOR_MAX} characters.`);
  if (/^(cc_|bearer\s)/i.test(s) || /(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[=:]/i.test(s)) {
    throw new HttpError(400, 'cursor looks like a credential. Send a sync position (an id, date or sync token), never a password or key.');
  }
  return s;
}

async function touchConnector(agent, slug, patch) {
  await updateProfile(agent.user.username, (cur) => ({
    ...cur,
    connectors: cur.connectors.map((c) => (c.slug === slug ? { ...c, ...patch(c) } : c)),
    agent_keys: cur.agent_keys.map((k) => (k.hash === agent.key.hash ? { ...k, last_used_at: new Date().toISOString() } : k)),
  }));
}

// Recommended data fields per kind (README). Checked lightly: known fields are coerced to their documented type and
// anything else is kept as sent.
const asList = (v) => (v == null ? v : (Array.isArray(v) ? v : [v]).filter((x) => x != null && x !== '').map((x) => (typeof x === 'object' ? x : String(x))));
const asBool = (v) => (v == null ? v : v === true || v === 'true' || v === 1 || v === '1');
const asText = (v, n = 500) => (v == null ? v : clean(typeof v === 'object' ? JSON.stringify(v) : v, n));
const asDirection = (v) => (v == null ? v : (/^(out|sent|outgoing|outbound)$/i.test(String(v)) ? 'out' : 'in'));
const SHAPES = {
  event: { calendar_name: asText, location: asText, attendees: asList, all_day: asBool },
  meeting: { calendar_name: asText, location: asText, attendees: asList, all_day: asBool },
  contact: { emails: asList, phones: asList, company: asText, group: asText },
  message: { direction: asDirection, thread_id: asText, from_handle: asText, is_group: asBool, service: asText },
  email: { direction: asDirection, unread: asBool, thread_id: asText, from_email: asText },
  news: { topic: asText, url: (v) => asText(v, 2000) },
};
export function shapeData(kind, data) {
  const shape = SHAPES[kind];
  if (!shape) return data;
  const out = { ...data };
  for (const [k, fix] of Object.entries(shape)) if (out[k] !== undefined) out[k] = fix(out[k]);
  return out;
}

// Checks and cleans a batch of items (shared by the agent push API and Claude's save_items tool).
export function normalizeItems(items, defaultScope) {
  items = Array.isArray(items) ? items : [];
  if (!items.length) throw new HttpError(400, 'Send at least one item.');
  if (items.length > MAX_ITEMS) throw new HttpError(413, `At most ${MAX_ITEMS} items per request.`);
  const rows = items.map((it, n) => {
    if (!it || typeof it !== 'object') throw new HttpError(400, `Item ${n} is not an object.`);
    const kind = String(it.kind || '').toLowerCase();
    if (!KINDS.includes(kind)) throw new HttpError(400, `Item ${n}: kind must be one of ${KINDS.join(', ')}`);
    const external_id = clean(it.external_id, 500);
    if (!external_id) throw new HttpError(400, `Item ${n}: external_id is required (used to de-duplicate).`);
    const data = it.data && typeof it.data === 'object' && !Array.isArray(it.data)
      ? JSON.parse(JSON.stringify(it.data, (k, v) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : v)))
      : {};
    if (JSON.stringify(data).length > 400000) throw new HttpError(413, `Item ${n}: data payload too large.`);
    return {
      kind, external_id,
      scope: it.scope === 'personal' || it.scope === 'work' ? it.scope : defaultScope,
      title: clean(it.title, 1000) || '',
      body: clean(it.body, 200000) || '',
      author: clean(it.author, 500),
      occurred_at: date(it.occurred_at, 'occurred_at', n),
      starts_at: date(it.starts_at, 'starts_at', n),
      ends_at: date(it.ends_at, 'ends_at', n),
      status: clean(it.status, 100),
      data: shapeData(kind, data),
      archived: it.archived === true,
    };
  });
  if (JSON.stringify(rows).length > 3_000_000) throw new HttpError(413, 'Batch too large; send fewer items per request.');
  return rows;
}

export async function pushItems(agent, body) {
  const connector = connectorFor(agent, body.connector);
  const cursor = cleanCursor(body.cursor);
  const rows = normalizeItems(body.items, connector.scope);
  await dropNote(agent.user, { type: 'items', connector: connector.slug, items: rows });
  await touchConnector(agent, connector.slug, (c) => ({ status: 'healthy', last_error: null, last_push_at: new Date().toISOString(), push_count: (c.push_count || 0) + rows.length, ...(cursor !== undefined ? { cursor } : {}) }));
  return { connector: connector.slug, received: rows.length, queued: true, ...(cursor !== undefined ? { cursor } : {}) };
}

// What the key can write to and where each source got to (no secrets: profile metadata only).
export function agentWhoami(agent) {
  return {
    key: agent.key.name,
    user: agent.user.name,
    connectors: (agent.user.connectors || []).filter((c) => agent.slugs.includes(c.slug)).map((c) => {
      const v = connectorView(c);
      return { slug: c.slug, label: c.label, scope: c.scope, status: v.status, last_error: v.last_error, last_push_at: c.last_push_at || null, push_count: c.push_count || 0, cursor: c.cursor ?? null };
    }),
    kinds: KINDS,
  };
}

function prepareFile(name, buf) {
  const v = validateFile(name, buf);
  if (v.error) throw new HttpError(415, v.error);
  const { text, status } = extractLocal(v.ext, buf);
  return { v, text: (text || '').replace(/\u0000/g, '').slice(0, 2_000_000), status, sha: crypto.createHash('sha256').update(buf).digest('hex') };
}

// Upload by the signed-in person: sealed with their data key.
export async function storeUpload(acct, { name, buf }) {
  const { v, text, status, sha } = prepareFile(name, buf);
  const existing = (await change(acct, () => undefined)).data.files.find((f) => f.sha256 === sha && !f.archived_at);
  if (existing) return { id: existing.id, name: existing.name, duplicate: true };
  const blob = await putFileBytes(acct.user.username, sealData(acct.keys, buf));
  const { result } = await change(acct, (d) => {
    const f = { id: nextId(d), connector: null, name: v.name, mime: v.mime, size: buf.length, sha256: sha, blob, sealed: 'data', text, extract_status: status, scope: 'work', archived_at: null, created_at: new Date().toISOString() };
    d.files.push(f);
    logActivity(d, 'user', 'file_stored', { file_id: f.id, size: buf.length });
    return { id: f.id, name: f.name, mime: f.mime, size: f.size, extract_status: f.extract_status, created_at: f.created_at };
  });
  return result;
}

// File from an agent: sealed with the person's public key, listed when the inbox is merged.
export async function storeAgentFile(agent, slug, { name, buf }) {
  const connector = connectorFor(agent, slug);
  if (!agent.user.keyring) throw new HttpError(409, `${agent.user.name} needs to sign in once before agents can send files.`);
  const { v, text, status, sha } = prepareFile(name, buf);
  const blob = await putFileBytes(agent.user.username, sealForOwner(agent.user.keyring.public_key, buf));
  await dropNote(agent.user, {
    type: 'file',
    file: { connector: connector.slug, name: v.name, mime: v.mime, size: buf.length, sha256: sha, blob, sealed: 'owner', text, extract_status: status, scope: connector.scope, created_at: new Date().toISOString() },
  });
  await touchConnector(agent, connector.slug, (c) => ({ status: 'healthy', last_push_at: new Date().toISOString(), push_count: (c.push_count || 0) + 1 }));
  return { name: v.name, size: buf.length, queued: true };
}

export async function reportStatus(agent, body) {
  const connector = connectorFor(agent, body.connector);
  const status = ['healthy', 'error', 'paused'].includes(body.status) ? body.status : 'error';
  const cursor = cleanCursor(body.cursor);
  await touchConnector(agent, connector.slug, () => ({ status, last_error: clean(body.message, 1000), ...(cursor !== undefined ? { cursor } : {}) }));
  return { ok: true, connector: connector.slug, status, ...(cursor !== undefined ? { cursor } : {}) };
}

export async function agentApproval(agent, body) {
  checkApproval(body || {});
  const p = body.payload || {};
  if (p.connector && !agent.slugs.includes(p.connector)) throw new HttpError(403, 'Not your source.');
  await dropNote(agent.user, {
    type: 'approval',
    approval: { action_type: body.action_type, title: String(body.title).slice(0, 300), detail: body.detail ? String(body.detail).slice(0, 20000) : null, payload: p, item_id: null, connector: p.connector || agent.slugs[0], requested_by: 'agent', decided_at: null, executed_at: null, result: null },
  });
  return { queued: true };
}

export async function agentBrief(agent, body) {
  const kind = ['morning', 'weekly', 'sales_weekly'].includes(body.kind) ? body.kind : 'sales_weekly';
  const content = String(body.markdown || '').trim();
  if (!content) throw new HttpError(400, 'Send markdown.');
  const forDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : new Date().toLocaleDateString('en-CA', { timeZone: agent.user.timezone });
  await dropNote(agent.user, { type: 'brief', brief: { kind, for_date: forDate, spoken: String(body.spoken || '').slice(0, 2000), content: content.slice(0, 100000), based_on: {} } });
  return { queued: true };
}

export async function pendingActions(agent) {
  return (await readOutbox(agent.user.username, agent.key.hash, agent.secret)).list;
}

export async function actionResult(agent, id, body) {
  const removed = await removeFromOutbox(agent.user.username, agent.key.hash, agent.secret, Number(id));
  if (!removed) throw new HttpError(404, 'No approved action with that id for this key.');
  await dropNote(agent.user, { type: 'action_result', id: Number(id), ok: body.ok !== false, detail: clean(body.detail, 2000) });
  return { id: Number(id), status: body.ok === false ? 'failed' : 'done' };
}
