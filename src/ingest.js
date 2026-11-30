// Agent pushes and file uploads land here.
import crypto from 'node:crypto';
import { q, one, tx } from './db.js';
import { HttpError } from './http.js';
import { log } from './auth.js';
import { validateFile, extractLocal } from './extract.js';
import { putSealed } from './storage.js';

export const KINDS = ['email', 'event', 'meeting', 'contact', 'message', 'metric', 'account', 'inventory', 'deduction', 'sales', 'note', 'doc', 'travel', 'reminder', 'home', 'voicemail', 'news'];
const MAX_ITEMS = 500;

const clean = (s, n) => (s == null ? null : String(s).replace(/\u0000/g, '').slice(0, n));
function date(v, field) {
  if (v == null || v === '') return null;
  const d = new Date(v);
  if (isNaN(d)) throw new HttpError(400, `Item field ${field} is not a valid date: ${String(v).slice(0, 40)}`);
  return d.toISOString();
}

export async function connectorBySlug(userId, slug, allowedIds) {
  const c = await one('SELECT id, slug, label, scope FROM connectors WHERE user_id = $1 AND slug = $2', [userId, String(slug || '')]);
  if (!c) throw new HttpError(404, `No connector "${slug}" for this user. Create it in Settings first.`);
  if (allowedIds && !allowedIds.includes(Number(c.id))) throw new HttpError(403, `This key is not allowed to write to "${slug}".`);
  return c;
}

export async function upsertItems(agent, body) {
  const connector = await connectorBySlug(agent.user.id, body.connector, agent.connectorIds);
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw new HttpError(400, 'Send { connector, items: [...] } with at least one item.');
  if (items.length > MAX_ITEMS) throw new HttpError(413, `At most ${MAX_ITEMS} items per request.`);
  const rows = items.map((it, n) => {
    if (!it || typeof it !== 'object') throw new HttpError(400, `Item ${n} is not an object.`);
    const kind = String(it.kind || '').toLowerCase();
    if (!KINDS.includes(kind)) throw new HttpError(400, `Item ${n}: kind must be one of ${KINDS.join(', ')}`);
    const ext = clean(it.external_id, 500);
    if (!ext) throw new HttpError(400, `Item ${n}: external_id is required (used to de-duplicate).`);
    const data = it.data && typeof it.data === 'object' ? it.data : {};
    const raw = JSON.stringify(data, (k, v) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : v));
    if (raw.length > 400000) throw new HttpError(413, `Item ${n}: data payload too large.`);
    return {
      kind, ext,
      scope: it.scope === 'personal' || it.scope === 'work' ? it.scope : connector.scope,
      title: clean(it.title, 1000) || '',
      body: clean(it.body, 200000) || '',
      author: clean(it.author, 500),
      occurred_at: date(it.occurred_at, 'occurred_at'),
      starts_at: date(it.starts_at, 'starts_at'),
      ends_at: date(it.ends_at, 'ends_at'),
      status: clean(it.status, 100),
      data: raw,
      archived: it.archived === true,
    };
  });
  let inserted = 0;
  let updated = 0;
  await tx(async (t) => {
    for (const r of rows) {
      const res = await t.query(
        `INSERT INTO items (user_id, connector_id, kind, external_id, scope, title, body, author, occurred_at, starts_at, ends_at, status, data, archived_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb, CASE WHEN $14::boolean THEN now() END)
         ON CONFLICT (user_id, connector_id, external_id) DO UPDATE SET
           kind = EXCLUDED.kind, scope = EXCLUDED.scope, title = EXCLUDED.title, body = EXCLUDED.body, author = EXCLUDED.author,
           occurred_at = EXCLUDED.occurred_at, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, status = EXCLUDED.status,
           data = EXCLUDED.data, updated_at = now(),
           archived_at = CASE WHEN $14::boolean THEN coalesce(items.archived_at, now()) ELSE items.archived_at END,
           triaged_at = CASE WHEN items.body IS DISTINCT FROM EXCLUDED.body THEN NULL ELSE items.triaged_at END
         RETURNING (xmax = 0) AS inserted`,
        [agent.user.id, connector.id, r.kind, r.ext, r.scope, r.title, r.body, r.author, r.occurred_at, r.starts_at, r.ends_at, r.status, r.data, r.archived],
      );
      if (res.rows[0].inserted) inserted++;
      else updated++;
    }
    await t.query(
      `UPDATE connectors SET status = 'healthy', last_push_at = now(), last_error = NULL, push_count = push_count + $2 WHERE id = $1`,
      [connector.id, rows.length],
    );
  });
  const kinds = {};
  for (const r of rows) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
  await log(agent.user.id, 'agent', agent.key.id, 'push_items', { connector: connector.slug, inserted, updated, kinds });
  return { connector: connector.slug, received: rows.length, inserted, updated };
}

export async function storeFile(userId, { name, buf, connectorId = null }, actor = ['user', userId]) {
  const v = validateFile(name, buf);
  if (v.error) throw new HttpError(415, v.error);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const dup = await one('SELECT id, name FROM files WHERE user_id = $1 AND sha256 = $2 AND archived_at IS NULL', [userId, sha]);
  if (dup) return { ...dup, duplicate: true };
  const owner = await one('SELECT public_key FROM users WHERE id = $1', [userId]);
  if (!owner || !owner.public_key) throw new HttpError(409, 'This person needs to sign in once before files can be stored for them.');
  const storageKey = await putSealed(userId, owner.public_key, buf);
  const { text, status } = extractLocal(v.ext, buf);
  const row = await one(
    `INSERT INTO files (user_id, connector_id, name, mime, size, sha256, storage_key, text, extract_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, name, mime, size, extract_status, created_at`,
    [userId, connectorId, v.name, v.mime, buf.length, sha, storageKey, (text || '').replace(/\u0000/g, '').slice(0, 2_000_000), status],
  );
  await log(userId, actor[0], actor[1], 'file_stored', { file_id: row.id, size: buf.length, mime: v.mime });
  return row;
}

export async function reportStatus(agent, body) {
  const connector = await connectorBySlug(agent.user.id, body.connector, agent.connectorIds);
  const status = ['healthy', 'error', 'paused'].includes(body.status) ? body.status : 'error';
  await q('UPDATE connectors SET status = $2, last_error = $3 WHERE id = $1', [connector.id, status, clean(body.message, 1000)]);
  await log(agent.user.id, 'agent', agent.key.id, 'status', { connector: connector.slug, status });
  return { ok: true };
}

// Approved outbound actions for this agent's connectors (the agent carries them out, then reports back).
export async function pendingActions(agent) {
  return q(
    `SELECT a.id, a.action_type, a.title, a.detail, a.payload, a.item_id, i.external_id AS item_external_id, c.slug AS connector, a.decided_at
       FROM approvals a LEFT JOIN connectors c ON c.id = a.connector_id LEFT JOIN items i ON i.id = a.item_id
      WHERE a.user_id = $1 AND a.status = 'approved' AND a.connector_id = ANY($2::bigint[])
      ORDER BY a.decided_at LIMIT 50`,
    [agent.user.id, agent.connectorIds],
  );
}

export async function actionResult(agent, id, body) {
  const a = await one(
    `UPDATE approvals SET status = $4, executed_at = now(), result = $5
      WHERE id = $2 AND user_id = $1 AND status = 'approved' AND connector_id = ANY($3::bigint[]) RETURNING id, status`,
    [agent.user.id, id, agent.connectorIds, body.ok === false ? 'failed' : 'done', clean(body.detail, 2000) || (body.ok === false ? 'Failed' : 'Done')],
  );
  if (!a) throw new HttpError(404, 'No approved action with that id for this key.');
  await log(agent.user.id, 'agent', agent.key.id, 'action_executed', { approval_id: a.id, status: a.status });
  return a;
}
