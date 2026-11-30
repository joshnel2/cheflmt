// Every dynamic route. Used by the Vercel function (api/index.js) and the local server (server.js).
import { q, one } from './db.js';
import { HttpError, json, send, readJson, readRaw, MAX_UPLOAD, intParam, bearer } from './http.js';
import {
  login, logout, sessionFromReq, requireSession, requireAdmin, requireAgent, createAgentKey,
  createPersonalToken, log, rateLimit, validatePassword,
} from './auth.js';
import { hashPassword, verifyPassword, safeEqual, unlockPrivateKey, resealPrivateKey } from './crypto.js';
import * as data from './data.js';
import { upsertItems, storeFile, reportStatus, pendingActions, actionResult, KINDS } from './ingest.js';
import { getOpened } from './storage.js';
import { WINDOWS } from './template.js';
import { PERSONAL_SOURCES } from './catalog.js';
import { onboardUser, addConnector, getOrg } from './users.js';
import { handleMcp } from './mcp.js';
import * as oauth from './oauth.js';
import { runDaily } from './jobs.js';
import { routines } from './routines.js';
import { bootstrap } from './bootstrap.js';

const routes = [];
const on = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });
const idOf = (m) => {
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, 'Not found.');
  return n;
};
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, agent_name: u.agent_name, timezone: u.timezone, layout: u.layout, settings: u.settings });

// ------------------------------------------------------------------ health
on('GET', '/api/health', async (req, res) => {
  await one('SELECT 1 AS ok');
  json(res, { ok: true, blob: !!process.env.BLOB_READ_WRITE_TOKEN });
});

// ------------------------------------------------------------------ auth
on('POST', '/api/auth/login', async (req, res) => {
  const body = await readJson(req);
  const { csrf } = await login(req, res, body.email, body.password);
  json(res, { ok: true, csrf });
});

on('POST', '/api/auth/logout', async (req, res) => {
  await requireSession(req);
  await logout(req, res);
  json(res, { ok: true });
});

on('GET', '/api/me', async (req, res) => {
  const s = await sessionFromReq(req);
  if (!s) throw new HttpError(401, 'Please sign in.');
  const org = await getOrg(s.user.org_id);
  const connected = await one(`SELECT count(*)::int AS n FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL AND (kind = 'personal' OR refresh_expires_at > now())`, [s.user.id]);
  json(res, { user: publicUser(s.user), csrf: s.csrf, org: { name: org.name }, windows: WINDOWS, claude_connected: connected.n > 0 });
});

on('POST', '/api/password', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  await rateLimit(`pw:${user.id}`, 5, 900);
  const row = await one('SELECT password_hash, private_key_enc, key_salt FROM users WHERE id = $1', [user.id]);
  if (!verifyPassword(String(b.current || ''), row.password_hash)) throw new HttpError(400, 'Current password is incorrect.');
  validatePassword(b.next);
  // The new password must keep opening the same files: re-seal the private key with it.
  const sealed = row.private_key_enc ? resealPrivateKey(unlockPrivateKey(row, String(b.current)), b.next) : { private_key_enc: null, key_salt: null };
  await q('UPDATE users SET password_hash = $2, private_key_enc = coalesce($3, private_key_enc), key_salt = coalesce($4, key_salt) WHERE id = $1',
    [user.id, hashPassword(b.next), sealed.private_key_enc, sealed.key_salt]);
  await log(user.id, 'user', user.id, 'password_changed');
  json(res, { ok: true });
});

// ------------------------------------------------------------------ profile & layout
on('PUT', '/api/layout', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const valid = new Set(WINDOWS.map((w) => w.id));
  const layout = [...new Set((b.layout || []).filter((id) => valid.has(id)))].slice(0, 8);
  await q('UPDATE users SET layout = $2 WHERE id = $1', [user.id, JSON.stringify(layout)]);
  json(res, { layout });
});

on('PUT', '/api/profile', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const tz = b.timezone || user.timezone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new HttpError(400, 'Unknown timezone.'); }
  const settings = { ...user.settings };
  if (Array.isArray(b.key_accounts)) settings.key_accounts = b.key_accounts.map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 30);
  if (Array.isArray(b.auto_approve)) settings.auto_approve = b.auto_approve.filter((t) => data.ACTION_TYPES.includes(t));
  const row = await one(
    `UPDATE users SET name = coalesce($2, name), agent_name = coalesce($3, agent_name), timezone = $4, settings = $5
      WHERE id = $1 RETURNING id, name, email, role, agent_name, timezone, layout, settings`,
    [user.id, b.name ? String(b.name).slice(0, 100) : null, b.agent_name ? String(b.agent_name).slice(0, 40) : null, tz, JSON.stringify(settings)],
  );
  await log(user.id, 'user', user.id, 'profile_updated');
  json(res, { user: row });
});

// ------------------------------------------------------------------ dashboard data
on('GET', '/api/glance', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, await data.glance(user));
});

on('GET', '/api/search', async (req, res) => {
  const { user } = await requireSession(req);
  const u = new URL(req.url, 'http://x');
  json(res, { results: await data.search(user.id, u.searchParams.get('q'), { kind: u.searchParams.get('kind') || null, scope: u.searchParams.get('scope') || null, limit: u.searchParams.get('limit') }) });
});

on('GET', '/api/items/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  json(res, await data.getItem(user.id, idOf(m)));
});

const WINDOW_DATA = {
  brief: async (u) => ({ brief: await data.latestBrief(u.id, 'morning') }),
  messages: async (u, p) => ({ messages: await data.messages(u.id, { kind: p.get('kind'), scope: p.get('scope'), unread: p.get('unread') === '1' }) }),
  contacts: async (u, p) => ({ contacts: await data.contacts(u.id, { query: p.get('q') }) }),
  priority: (u) => data.priorityInbox(u.id),
  calendar: async (u) => ({ events: await data.calendar(u.id, {}) }),
  todos: async (u) => ({ todos: await data.listTodos(u.id) }),
  meetings: async (u) => ({ meetings: await data.meetings(u.id) }),
  approvals: async (u) => ({ approvals: await data.listApprovals(u.id, 'pending'), recent: (await data.listApprovals(u.id, 'all', 8)).filter((a) => a.status !== 'pending') }),
  waiting: async (u) => ({ emails: await data.waitingOn(u.id) }),
  accounts: async (u) => ({ accounts: await data.keyAccounts(u) }),
  metrics: async (u) => ({ series: await data.metrics(u.id) }),
  family: async (u) => ({ items: await data.family(u.id) }),
  files: async (u) => ({ files: await data.listFiles(u.id, 12) }),
  inventory: async (u) => ({ rows: await data.inventory(u.id) }),
  deductions: async (u) => ({ rows: await data.deductions(u.id) }),
  sales: async (u) => ({ brief: await data.latestBrief(u.id, 'sales_weekly'), series: (await data.metrics(u.id)).filter((s) => /sales|pos|units|\$/i.test(s.name)) }),
  rollout: async (u) => data.rollout(u.org_id),
};

on('GET', '/api/windows/([a-z]+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const fn = WINDOW_DATA[m[1]];
  if (!fn) throw new HttpError(404, 'Unknown window.');
  json(res, await fn(user, new URL(req.url, 'http://x').searchParams));
});

// ------------------------------------------------------------------ to-dos
on('POST', '/api/todos', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  json(res, await data.addTodo(user.id, { title: b.title, due_at: b.due_at, notes: b.notes, scope: b.scope }), 201);
});
on('PATCH', '/api/todos/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  json(res, await data.updateTodo(user.id, idOf(m), await readJson(req)));
});
on('DELETE', '/api/todos/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  json(res, await data.archiveTodo(user.id, idOf(m)));
});

// ------------------------------------------------------------------ priority flags, approvals, briefs
on('POST', '/api/flags/(\\d+)/resolve', async (req, res, m) => {
  const { user } = await requireSession(req);
  json(res, await data.resolveFlag(user.id, idOf(m)));
});

on('POST', '/api/flags/(\\d+)/draft', async (req, res, m) => {
  // "Use this draft": turns the suggested reply into an approval (still needs a yes to send).
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const flag = await one('SELECT f.id, f.item_id, f.draft_reply, i.title FROM flags f JOIN items i ON i.id = f.item_id WHERE f.user_id = $1 AND f.id = $2', [user.id, idOf(m)]);
  if (!flag) throw new HttpError(404, 'Not found.');
  const body = String(b.body || flag.draft_reply || '').trim();
  if (!body) throw new HttpError(400, 'The draft is empty.');
  const a = await data.createApproval(user, {
    action_type: 'reply_email', title: `Reply: Re: ${flag.title}`, detail: body,
    payload: { subject: `Re: ${flag.title}`, body }, item_id: flag.item_id,
  }, 'user');
  json(res, a, 201);
});

on('GET', '/api/approvals', async (req, res) => {
  const { user } = await requireSession(req);
  const status = new URL(req.url, 'http://x').searchParams.get('status') || 'pending';
  json(res, { approvals: await data.listApprovals(user.id, status) });
});
on('POST', '/api/approvals/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  json(res, await data.decideApproval(user.id, idOf(m), b.decision));
});

on('GET', '/api/routines', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, { routines: routines(user) });
});

// ------------------------------------------------------------------ files
on('GET', '/api/files', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, { files: await data.listFiles(user.id, 100) });
});

on('POST', '/api/files', async (req, res) => {
  const { user } = await requireSession(req);
  await rateLimit(`upload:${user.id}`, 60, 3600);
  const name = decodeURIComponent(String(req.headers['x-filename'] || ''));
  const buf = await readRaw(req, MAX_UPLOAD);
  json(res, await storeFile(user.id, { name, buf }), 201);
});

on('GET', '/api/files/(\\d+)/download', async (req, res, m) => {
  const session = await requireSession(req);
  const { user } = session;
  const f = await one('SELECT name, mime, storage_key FROM files WHERE user_id = $1 AND id = $2 AND archived_at IS NULL', [user.id, idOf(m)]);
  if (!f) throw new HttpError(404, 'Not found.');
  const buf = await getOpened(f.storage_key, session.privateKey());
  await log(user.id, 'user', user.id, 'file_downloaded', { file: idOf(m) });
  send(res, 200, buf, {
    'Content-Type': f.mime,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'Cache-Control': 'private, no-store',
  });
});

on('DELETE', '/api/files/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const r = await one('UPDATE files SET archived_at = now() WHERE user_id = $1 AND id = $2 RETURNING id', [user.id, idOf(m)]);
  if (!r) throw new HttpError(404, 'Not found.');
  await log(user.id, 'user', user.id, 'file_archived', { file: r.id });
  json(res, { ok: true, archived: true });
});

// ------------------------------------------------------------------ connectors, agent keys, MCP tokens
on('GET', '/api/connectors', async (req, res) => {
  const { user } = await requireSession(req);
  const connectors = await q(
    `SELECT c.id, c.slug, c.label, c.scope, c.system, c.status, c.last_push_at, c.last_error, c.push_count,
            (SELECT count(*) FROM items i WHERE i.connector_id = c.id) AS items
       FROM connectors c WHERE c.user_id = $1 ORDER BY c.created_at`,
    [user.id],
  );
  const keys = await q(`SELECT id, name, prefix, connector_ids, created_at, last_used_at, revoked_at FROM agent_keys WHERE user_id = $1 ORDER BY created_at DESC`, [user.id]);
  const tokens = await q(`SELECT id, kind, name, prefix, client_id, created_at, last_used_at, expires_at FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL AND (kind = 'personal' OR refresh_expires_at > now()) ORDER BY created_at DESC`, [user.id]);
  const catalog = await q(`SELECT name, category, connection_path, wave FROM catalog_systems WHERE org_id = $1 ORDER BY sort`, [user.org_id]);
  json(res, { connectors, keys, tokens, suggestions: PERSONAL_SOURCES, catalog, kinds: KINDS });
});

on('POST', '/api/connectors', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, await addConnector(user.id, await readJson(req)), 201);
});

on('PATCH', '/api/connectors/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const status = b.paused ? 'paused' : 'waiting';
  const r = await one('UPDATE connectors SET status = $3 WHERE user_id = $1 AND id = $2 RETURNING id, status', [user.id, idOf(m), status]);
  if (!r) throw new HttpError(404, 'Not found.');
  json(res, r);
});

on('POST', '/api/agent-keys', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const ids = (b.connector_ids || []).map(Number).filter(Number.isSafeInteger);
  json(res, await createAgentKey(user.id, String(b.name || 'Agent').slice(0, 80), ids), 201);
});

on('DELETE', '/api/agent-keys/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const r = await one('UPDATE agent_keys SET revoked_at = now() WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING id', [user.id, idOf(m)]);
  if (!r) throw new HttpError(404, 'Not found.');
  await log(user.id, 'user', user.id, 'agent_key_revoked', { key_id: r.id });
  json(res, { ok: true });
});

on('POST', '/api/mcp-tokens', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  json(res, await createPersonalToken(user.id, String(b.name || 'Claude').slice(0, 80)), 201);
});

on('DELETE', '/api/mcp-tokens/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const r = await one('UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING id', [user.id, idOf(m)]);
  if (!r) throw new HttpError(404, 'Not found.');
  await log(user.id, 'user', user.id, 'mcp_token_revoked', { token_id: r.id });
  json(res, { ok: true });
});

on('GET', '/api/activity', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, { activity: await q('SELECT actor_type, actor_id, action, detail, created_at FROM activity_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [user.id]) });
});

on('GET', '/api/usage', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, { usage: await data.usage(user.id) });
});

// ------------------------------------------------------------------ admin (health and costs, never contents)
on('GET', '/api/admin/overview', async (req, res) => {
  const { user } = await requireAdmin(req);
  const users = await q(
    `SELECT u.id, u.name, u.email, u.role, u.agent_name, u.timezone, u.created_at, u.disabled_at,
            (SELECT max(created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login,
            (SELECT count(*)::int FROM activity_log a WHERE a.user_id = u.id AND a.actor_type = 'mcp' AND a.created_at > now() - interval '30 days') AS claude_calls_30d,
            (SELECT count(*)::int FROM activity_log a WHERE a.user_id = u.id AND a.actor_type = 'agent' AND a.created_at > now() - interval '30 days') AS agent_pushes_30d,
            (SELECT max(created_at) FROM activity_log a WHERE a.user_id = u.id AND a.actor_type = 'mcp') AS last_claude
       FROM users u WHERE u.org_id = $1 ORDER BY u.id`,
    [user.org_id],
  );
  const connectors = await q(
    `SELECT c.user_id, c.slug, c.label, c.scope, c.status, c.last_push_at, c.last_error IS NOT NULL AS has_error, c.push_count
       FROM connectors c JOIN users u ON u.id = c.user_id WHERE u.org_id = $1 ORDER BY c.user_id, c.created_at`,
    [user.org_id],
  );
  const jobs = await q(
    `SELECT a.actor_type, a.action, count(*)::int AS n FROM activity_log a JOIN users u ON u.id = a.user_id
      WHERE u.org_id = $1 AND a.created_at > now() - interval '30 days' AND a.actor_type IN ('mcp','agent','system')
      GROUP BY a.actor_type, a.action ORDER BY n DESC LIMIT 30`,
    [user.org_id],
  );
  json(res, { users, connectors, jobs });
});

on('POST', '/api/admin/users', async (req, res) => {
  const { user } = await requireAdmin(req);
  const b = await readJson(req);
  const created = await onboardUser({
    orgId: user.org_id, email: b.email, name: String(b.name || '').trim() || 'New user', password: b.password,
    agentName: b.agent_name, timezone: b.timezone, role: b.role === 'admin' ? 'admin' : 'user',
  }, user.id);
  json(res, { user: publicUser(created) }, 201);
});

on('PATCH', '/api/admin/users/(\\d+)', async (req, res, m) => {
  const { user } = await requireAdmin(req);
  const b = await readJson(req);
  const id = idOf(m);
  if (id === Number(user.id)) throw new HttpError(400, "You can't disable yourself.");
  const r = await one(
    `UPDATE users SET disabled_at = CASE WHEN $3::boolean THEN now() ELSE NULL END WHERE id = $1 AND org_id = $2 RETURNING id, disabled_at`,
    [id, user.org_id, !!b.disabled],
  );
  if (!r) throw new HttpError(404, 'Not found.');
  if (b.disabled) await q('DELETE FROM sessions WHERE user_id = $1', [id]);
  await log(id, 'admin', user.id, b.disabled ? 'user_disabled' : 'user_enabled');
  json(res, r);
});

on('PATCH', '/api/admin/catalog/(\\d+)', async (req, res, m) => {
  const { user } = await requireAdmin(req);
  const b = await readJson(req);
  const r = await one(
    `UPDATE catalog_systems SET status = coalesce($3, status), owner = coalesce($4, owner), wave = coalesce($5, wave)
      WHERE id = $1 AND org_id = $2 RETURNING id, name, status, owner, wave`,
    [idOf(m), user.org_id, b.status || null, b.owner ?? null, b.wave || null],
  );
  if (!r) throw new HttpError(404, 'Not found.');
  json(res, r);
});

// ------------------------------------------------------------------ agent push API (per-agent keys)
on('GET', '/api/agent/whoami', async (req, res) => {
  const a = await requireAgent(req);
  const connectors = await q('SELECT slug, label, scope FROM connectors WHERE user_id = $1 AND id = ANY($2::bigint[])', [a.user.id, a.connectorIds]);
  json(res, { key: a.key.name, user: a.user.name, connectors, kinds: KINDS });
});
on('POST', '/api/agent/items', async (req, res) => {
  const a = await requireAgent(req);
  json(res, await upsertItems(a, await readJson(req)));
});
on('POST', '/api/agent/files', async (req, res) => {
  const a = await requireAgent(req);
  const slug = String(req.headers['x-connector'] || '');
  const c = await one('SELECT id FROM connectors WHERE user_id = $1 AND slug = $2 AND id = ANY($3::bigint[])', [a.user.id, slug, a.connectorIds]);
  if (!c) throw new HttpError(403, 'Send X-Connector with a connector this key may write to.');
  const buf = await readRaw(req, MAX_UPLOAD);
  json(res, await storeFile(a.user.id, { name: decodeURIComponent(String(req.headers['x-filename'] || '')), buf, connectorId: c.id }, ['agent', a.key.id]), 201);
});
on('POST', '/api/agent/status', async (req, res) => {
  const a = await requireAgent(req);
  json(res, await reportStatus(a, await readJson(req)));
});
on('GET', '/api/agent/actions', async (req, res) => {
  const a = await requireAgent(req);
  json(res, { actions: await pendingActions(a) });
});
on('POST', '/api/agent/actions/(\\d+)/result', async (req, res, m) => {
  const a = await requireAgent(req);
  json(res, await actionResult(a, idOf(m), await readJson(req)));
});
on('POST', '/api/agent/briefs', async (req, res) => {
  // An agent may also write a summary (e.g. a weekly sales summary it built from exports).
  const a = await requireAgent(req);
  json(res, await data.saveBrief(a.user, await readJson(req), ['agent', a.key.id]), 201);
});
on('POST', '/api/agent/approvals', async (req, res) => {
  // Agents may also propose actions (e.g. "this invite needs a reply"); they still need the person's yes.
  const a = await requireAgent(req);
  json(res, await data.createApproval(a.user, await readJson(req), 'agent'), 201);
});

// ------------------------------------------------------------------ cron
on('GET', '/api/cron/daily', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(bearer(req) || '', secret)) throw new HttpError(401, 'Unauthorized (set CRON_SECRET to enable the daily job).');
  json(res, await runDaily({}));
});

// ------------------------------------------------------------------ MCP + OAuth
for (const m of ['GET', 'POST', 'DELETE']) on(m, '/mcp', handleMcp);
on('GET', '/\\.well-known/oauth-protected-resource(?:/mcp)?', async (req, res) => oauth.protectedResource(req, res));
on('GET', '/\\.well-known/oauth-authorization-server(?:/.*)?', async (req, res) => oauth.authServerMetadata(req, res));
on('GET', '/\\.well-known/openid-configuration', async (req, res) => oauth.authServerMetadata(req, res));
on('POST', '/oauth/register', oauth.register);
on('GET', '/oauth/authorize', oauth.authorize);
on('POST', '/oauth/authorize', oauth.authorize);
on('POST', '/oauth/token', oauth.token);
on('POST', '/oauth/revoke', oauth.revoke);

// ------------------------------------------------------------------ dispatcher
const CORS_PATHS = /^\/(mcp|oauth\/(token|register|revoke)|\.well-known\/)/;

export async function handle(req, res) {
  const path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/';
  if (CORS_PATHS.test(path)) {
    // Claude's web client calls the MCP/OAuth endpoints cross-origin with bearer tokens (no cookies).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
    if (req.method === 'OPTIONS') return send(res, 204, '');
  }
  try {
    await bootstrap().catch((e) => console.error('bootstrap failed', e.message));
    let matchedPath = false;
    for (const r of routes) {
      const m = path.match(r.re);
      if (!m) continue;
      matchedPath = true;
      if (r.method !== req.method) continue;
      return await r.handler(req, res, m);
    }
    throw new HttpError(matchedPath ? 405 : 404, matchedPath ? 'Method not allowed.' : 'Not found.');
  } catch (e) {
    if (res.headersSent) return;
    if (e instanceof HttpError) return json(res, { error: e.message, ...e.extra }, e.status);
    console.error(e);
    return json(res, { error: 'Something went wrong on our side.' }, 500);
  }
}
