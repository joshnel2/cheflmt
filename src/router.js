// Every dynamic route. Used by the Vercel function (api/index.js) and the local server (server.js).
import { HttpError, json, send, readJson, readRaw, MAX_UPLOAD, redirect, setCookie, parseCookies, baseUrl } from './http.js';
import * as sources from './sources.js';
import {
  login, logout, sessionFromReq, requireSession, requireAdmin, requireAgent, createAgentKey, revokeAgentKey,
  issueToken, revokeToken, rateLimit, changePassword, updateProfile, publicUser, listProfiles, createUser,
  validTimezone, bootstrap,
} from './accounts.js';
import * as data from './data.js';
import { change, load, getFileBytes } from './store.js';
import { pushItems, storeUpload, storeAgentFile, reportStatus, pendingActions, actionResult, agentApproval, agentBrief, agentWhoami, connectorView, KINDS } from './ingest.js';
import { openData, openAsOwner } from './crypto.js';
import { storageMode } from './repo.js';
import { WINDOWS } from './template.js';
import { PERSONAL_SOURCES, CATALOG } from './catalog.js';
import { handleMcp } from './mcp.js';
import * as oauth from './oauth.js';
import { routines } from './routines.js';
import { requireFinance, requirePerson, hasFinance } from './finance/access.js';
import { safeError, financeKey } from './finance/secure.js';
import { safeEqual } from './crypto.js';

const routes = [];
const on = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });
const idOf = (m) => {
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, 'Not found.');
  return n;
};

// ------------------------------------------------------------------ health: says exactly what's missing
on('GET', '/api/health', async (req, res) => {
  const out = { ok: true, storage: storageMode(), github_token: !!process.env.GITHUB_TOKEN };
  if (process.env.VERCEL && !process.env.GITHUB_TOKEN) {
    out.ok = false;
    out.problem = 'GITHUB_TOKEN is not set in Vercel, so the site cannot read or save data. Add it under Settings → Environment Variables, then redeploy.';
  } else {
    try { await bootstrap(); } catch (e) { out.ok = false; out.problem = e.message; }
  }
  json(res, out, out.ok ? 200 : 503);
});

// ------------------------------------------------------------------ sign in
on('POST', '/api/auth/login', async (req, res) => {
  const body = await readJson(req);
  const { csrf } = await login(req, res, body.email || body.username, body.password);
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
  // sources: status only (for the dashboard's "waiting for …" empty states). Agent logins have none.
  const sources = s.user.kind === 'agent' ? [] : (s.user.connectors || []).map((c) => { const v = connectorView(c); return { slug: c.slug, label: c.label, scope: c.scope, status: v.status }; });
  json(res, { user: publicUser(s.user), csrf: s.csrf, org: { name: 'Chef LMT Foods' }, windows: WINDOWS, sources, claude_connected: (s.user.tokens || []).length > 0 });
});

on('POST', '/api/password', async (req, res) => {
  const acct = await requireSession(req);
  const b = await readJson(req);
  rateLimit(`pw:${acct.user.username}`, 5, 900);
  await changePassword(acct, String(b.current || ''), b.next);
  json(res, { ok: true });
});

// ------------------------------------------------------------------ profile & layout
on('PUT', '/api/layout', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const valid = new Set(WINDOWS.map((w) => w.id));
  const layout = [...new Set((b.layout || []).filter((id) => valid.has(id)))].slice(0, 8);
  await updateProfile(user.username, (cur) => ({ ...cur, layout }));
  json(res, { layout });
});

on('PUT', '/api/profile', async (req, res) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const tz = b.timezone || user.timezone;
  if (!validTimezone(tz)) throw new HttpError(400, 'Unknown timezone.');
  const next = await updateProfile(user.username, (cur) => {
    const settings = { ...cur.settings };
    if (Array.isArray(b.key_accounts)) settings.key_accounts = b.key_accounts.map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 30);
    if (Array.isArray(b.auto_approve)) settings.auto_approve = b.auto_approve.filter((t) => data.ACTION_TYPES.includes(t));
    return { ...cur, name: b.name ? String(b.name).slice(0, 100) : cur.name, agent_name: b.agent_name ? String(b.agent_name).slice(0, 40) : cur.agent_name, timezone: tz, settings };
  });
  json(res, { user: publicUser(next) });
});

// ------------------------------------------------------------------ dashboard data
on('GET', '/api/glance', async (req, res) => {
  json(res, await data.glance(await requireSession(req)));
});

on('GET', '/api/search', async (req, res) => {
  const acct = await requireSession(req);
  const u = new URL(req.url, 'http://x');
  json(res, { results: await data.search(acct, u.searchParams.get('q'), { kind: u.searchParams.get('kind') || null, scope: u.searchParams.get('scope') || null, limit: u.searchParams.get('limit') }) });
});

on('GET', '/api/items/(\\d+)', async (req, res, m) => {
  json(res, await data.getItem(await requireSession(req), idOf(m)));
});

const WINDOW_DATA = {
  brief: async (a) => ({ brief: await data.latestBrief(a, 'morning') }),
  messages: async (a, p) => ({ messages: await data.messages(a, { kind: p.get('kind'), scope: p.get('scope'), unread: p.get('unread') === '1' }) }),
  contacts: async (a, p) => ({ contacts: await data.contacts(a, { query: p.get('q') }) }),
  priority: (a) => data.priorityInbox(a),
  calendar: async (a) => ({ events: await data.calendar(a, {}) }),
  todos: async (a) => ({ todos: await data.listTodos(a) }),
  meetings: async (a) => ({ meetings: await data.meetings(a) }),
  approvals: async (a) => ({ approvals: await data.listApprovals(a, 'pending'), recent: (await data.listApprovals(a, 'all', 8)).filter((x) => x.status !== 'pending') }),
  waiting: async (a) => ({ emails: await data.waitingOn(a) }),
  accounts: async (a) => ({ accounts: await data.keyAccounts(a) }),
  metrics: async (a) => ({ series: await data.metrics(a) }),
  family: async (a) => ({ items: await data.family(a) }),
  files: async (a) => ({ files: await data.listFiles(a, 12) }),
  inventory: async (a) => ({ rows: await data.inventory(a) }),
  deductions: async (a) => ({ rows: await data.deductions(a) }),
  sales: async (a) => ({ brief: await data.latestBrief(a, 'sales_weekly'), series: (await data.metrics(a)).filter((s) => /sales|pos|units|revenue|orders|\$/i.test(s.name)) }),
  rollout: async () => data.rollout(),
  projects: async (a) => ({ projects: await data.projects(a) }),
  news: async (a) => ({ news: await data.news(a) }),
  pulse: (a) => data.pulse(a),
};

on('GET', '/api/windows/([a-z]+)', async (req, res, m) => {
  const acct = await requireSession(req);
  const fn = WINDOW_DATA[m[1]];
  if (!fn) throw new HttpError(404, 'Unknown window.');
  json(res, await fn(acct, new URL(req.url, 'http://x').searchParams));
});

// ------------------------------------------------------------------ to-dos
on('POST', '/api/todos', async (req, res) => {
  const acct = await requireSession(req);
  const b = await readJson(req);
  json(res, await data.addTodo(acct, { title: b.title, due_at: b.due_at, notes: b.notes, scope: b.scope }), 201);
});
on('PATCH', '/api/todos/(\\d+)', async (req, res, m) => {
  const acct = await requireSession(req);
  json(res, await data.updateTodo(acct, idOf(m), await readJson(req)));
});
on('DELETE', '/api/todos/(\\d+)', async (req, res, m) => {
  json(res, await data.archiveTodo(await requireSession(req), idOf(m)));
});

// ------------------------------------------------------------------ priority flags, approvals, briefs
on('POST', '/api/flags/(\\d+)/resolve', async (req, res, m) => {
  json(res, await data.resolveFlag(await requireSession(req), idOf(m)));
});

on('POST', '/api/flags/(\\d+)/draft', async (req, res, m) => {
  // "Send for approval": the suggested reply becomes an approval (still needs a yes to send).
  const acct = await requireSession(req);
  const b = await readJson(req);
  const d = await load(acct);
  const flag = d.flags.find((f) => f.id === idOf(m));
  const item = flag && d.items.find((x) => x.id === flag.item_id);
  if (!flag || !item) throw new HttpError(404, 'Not found.');
  const body = String(b.body || flag.draft_reply || '').trim();
  if (!body) throw new HttpError(400, 'The draft is empty.');
  json(res, await data.createApproval(acct, { action_type: 'reply_email', title: `Reply: Re: ${item.title}`, detail: body, payload: { subject: `Re: ${item.title}`, body }, item_id: item.id }, 'user'), 201);
});

on('GET', '/api/approvals', async (req, res) => {
  const acct = await requireSession(req);
  json(res, { approvals: await data.listApprovals(acct, new URL(req.url, 'http://x').searchParams.get('status') || 'pending') });
});
on('POST', '/api/approvals/(\\d+)', async (req, res, m) => {
  const acct = await requireSession(req);
  const b = await readJson(req);
  json(res, await data.decideApproval(acct, idOf(m), b.decision));
});

on('GET', '/api/routines', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, { routines: routines(user) });
});

// ------------------------------------------------------------------ files
on('GET', '/api/files', async (req, res) => {
  json(res, { files: await data.listFiles(await requireSession(req), 100) });
});

on('POST', '/api/files', async (req, res) => {
  const acct = await requireSession(req);
  rateLimit(`upload:${acct.user.username}`, 60, 3600);
  let name = String(req.headers['x-filename'] || '');
  try { name = decodeURIComponent(name); } catch {}
  const buf = await readRaw(req, MAX_UPLOAD);
  json(res, await storeUpload(acct, { name, buf }), 201);
});

on('GET', '/api/files/(\\d+)/download', async (req, res, m) => {
  const acct = await requireSession(req);
  const d = await load(acct);
  const f = d.files.find((x) => x.id === idOf(m) && !x.archived_at);
  if (!f) throw new HttpError(404, 'Not found.');
  const sealed = await getFileBytes(acct.user.username, f.blob);
  const buf = f.sealed === 'owner' ? openAsOwner(acct.keys, sealed) : openData(acct.keys, sealed);
  send(res, 200, buf, { 'Content-Type': f.mime, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store' });
});

on('DELETE', '/api/files/(\\d+)', async (req, res, m) => {
  const acct = await requireSession(req);
  const { result } = await change(acct, (d) => {
    const f = d.files.find((x) => x.id === idOf(m) && !x.archived_at);
    if (!f) throw new HttpError(404, 'Not found.');
    f.archived_at = new Date().toISOString();
    return { ok: true, archived: true };
  });
  json(res, result);
});

// ------------------------------------------------------------------ sources, agent keys, Claude tokens
on('GET', '/api/connectors', async (req, res) => {
  const { user } = await requireSession(req);
  json(res, {
    connectors: (user.connectors || []).map((c, i) => ({ id: i + 1, ...connectorView(c) })),
    keys: (user.agent_keys || []).map(({ hash, ...k }) => k),
    tokens: (user.tokens || []).map(({ hash, ...t }) => t),
    suggestions: PERSONAL_SOURCES,
    catalog: CATALOG.map((s) => ({ name: s.name, category: s.category, connection_path: s.connection_path, wave: s.wave })),
    kinds: KINDS,
  });
});

on('POST', '/api/connectors', async (req, res) => {
  const { user } = await requireSession(req);
  requirePerson(user);
  const b = await readJson(req);
  const slug = String(b.slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  if (!slug) throw new HttpError(400, 'A source needs a short id like "gmail" or "outlook-work".');
  let made = null;
  await updateProfile(user.username, (cur) => {
    if (cur.connectors.some((c) => c.slug === slug)) throw new HttpError(409, `You already have a source called "${slug}".`);
    made = { slug, label: String(b.label || slug).slice(0, 100), scope: b.scope === 'personal' ? 'personal' : 'work', system: b.system || null, status: 'waiting', last_push_at: null, last_error: null, push_count: 0, created_at: new Date().toISOString() };
    return { ...cur, connectors: [...cur.connectors, made] };
  });
  json(res, made, 201);
});

on('PATCH', '/api/connectors/(\\d+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  const b = await readJson(req);
  const i = idOf(m) - 1;
  if (!user.connectors[i]) throw new HttpError(404, 'Not found.');
  await updateProfile(user.username, (cur) => ({ ...cur, connectors: cur.connectors.map((c, j) => (j === i ? { ...c, status: b.paused ? 'paused' : 'waiting' } : c)) }));
  json(res, { ok: true });
});

on('POST', '/api/agent-keys', async (req, res) => {
  const acct = await requireSession(req);
  const b = await readJson(req);
  // Accept source ids (slugs) or the numeric ids the settings page shows.
  const slugs = (b.connector_ids || b.connectors || []).map((v) => (typeof v === 'number' || /^\d+$/.test(String(v)) ? acct.user.connectors[Number(v) - 1]?.slug : String(v))).filter(Boolean);
  const k = await createAgentKey(acct, b.name, slugs);
  await change(acct, (d) => { d.agent_secrets[k.hash] = k.secret; });
  json(res, { id: k.id, name: k.name, prefix: k.prefix, connectors: k.connectors, created_at: k.created_at, key: k.key }, 201);
});

on('DELETE', '/api/agent-keys/([A-Za-z0-9]+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  await revokeAgentKey(user.username, m[1]);
  json(res, { ok: true });
});

// ------------------------------------------------------------------ Connect a source (/connect)
// Signed-in people only (never agent logins or agent keys). Secrets go in, never out: responses carry status only.
async function requireConnector(req) {
  const acct = await requireSession(req);
  requirePerson(acct.user);
  return acct;
}
const PROVIDER_RE = '(apple|yahoo|google|microsoft)';
on('GET', '/api/connect', async (req, res) => json(res, sources.connectPage((await requireConnector(req)).user)));
on('POST', '/api/connect/(apple|yahoo)', async (req, res, m) => {
  const { user } = await requireConnector(req);
  rateLimit(`connect:${user.username}`, 10, 600);
  json(res, await sources.savePassword(user, m[1], await readJson(req)), 201);
});
on('POST', `/api/connect/${PROVIDER_RE}/test`, async (req, res, m) => {
  const { user } = await requireConnector(req);
  rateLimit(`connect-test:${user.username}`, 20, 600);
  json(res, await sources.testConnection(user, m[1]));
});
on('DELETE', `/api/connect/${PROVIDER_RE}`, async (req, res, m) => {
  const { user } = await requireConnector(req);
  json(res, await sources.disconnect(user, m[1]));
});
on('GET', '/api/connect/(google|microsoft)/start', async (req, res, m) => {
  const { user } = await requireConnector(req);
  let go;
  try { go = sources.oauthStart(user, m[1], baseUrl(req)); } catch (e) { return redirect(res, `/connect?error=${e.status === 503 ? 'setup' : 'start'}&provider=${m[1]}`); }
  setCookie(req, res, sources.STATE_COOKIE, go.nonce, 600);
  redirect(res, go.url);
});
on('GET', '/api/connect/(google|microsoft)/callback', async (req, res, m) => {
  const acct = await sessionFromReq(req);
  if (!acct || acct.user.kind === 'agent') return redirect(res, '/login?next=/connect');
  const nonce = parseCookies(req)[sources.STATE_COOKIE];
  setCookie(req, res, sources.STATE_COOKIE, '', 0);
  let dest;
  try { dest = await sources.oauthCallback(acct.user, m[1], new URL(req.url, 'http://x').searchParams, nonce, baseUrl(req)); } catch { dest = `error=save&provider=${m[1]}`; }
  redirect(res, `/connect?${dest}`);
});
on('POST', '/api/connect/imessage/keys', async (req, res) => {
  const acct = await requireConnector(req);
  rateLimit(`connect:${acct.user.username}`, 10, 600);
  const b = await readJson(req);
  const k = await sources.createMacKey(acct, b.device);
  await change(acct, (d) => { d.agent_secrets[k.hash] = k.secret; });
  json(res, { id: k.id, name: k.name, prefix: k.prefix, connectors: k.connectors, created_at: k.created_at, key: k.key }, 201);
});
on('DELETE', '/api/connect/imessage/keys/([A-Za-z0-9]+)', async (req, res, m) => {
  const { user } = await requireConnector(req);
  json(res, await sources.revokeMacKey(user, m[1]));
});

on('POST', '/api/mcp-tokens', async (req, res) => {
  const acct = await requireSession(req);
  const b = await readJson(req);
  const t = await issueToken(acct, { kind: 'personal', name: String(b.name || 'Claude').slice(0, 80) });
  json(res, { id: t.id, name: b.name || 'Claude', token: t.token }, 201);
});

on('DELETE', '/api/mcp-tokens/([A-Za-z0-9]+)', async (req, res, m) => {
  const { user } = await requireSession(req);
  await revokeToken(user.username, m[1]);
  json(res, { ok: true });
});

on('GET', '/api/activity', async (req, res) => {
  const acct = await requireSession(req);
  json(res, { activity: (await data.activity(acct)).map((a) => ({ actor_type: a.actor, action: a.action, detail: a.detail, created_at: a.at })) });
});

on('GET', '/api/usage', async (req, res) => {
  json(res, { usage: await data.usage(await requireSession(req)) });
});

// ------------------------------------------------------------------ admin (people and source health, never contents)
on('GET', '/api/admin/overview', async (req, res) => {
  await requireAdmin(req);
  const people = await listProfiles();
  json(res, {
    users: people.map((p) => ({
      id: p.username, name: p.name, email: p.username, role: p.role, kind: p.kind || 'person', finance: publicUser(p).finance, agent_name: p.agent_name, created_at: p.created_at, disabled_at: p.disabled_at,
      signed_in_once: !!p.keyring, claude_connections: (p.tokens || []).length, agent_keys: (p.agent_keys || []).filter((k) => !k.revoked_at).length,
      last_push: (p.connectors || []).map((c) => c.last_push_at).filter(Boolean).sort().at(-1) || null,
    })),
    connectors: people.flatMap((p) => (p.connectors || []).map((c) => ({ user_id: p.username, slug: c.slug, label: c.label, scope: c.scope, status: c.status, last_push_at: c.last_push_at, has_error: !!c.last_error, push_count: c.push_count || 0 }))),
  });
});

on('POST', '/api/admin/users', async (req, res) => {
  await requireAdmin(req);
  const b = await readJson(req);
  const p = await createUser({ username: b.username || b.email, name: String(b.name || '').trim(), password: b.password, agentName: b.agent_name, timezone: b.timezone, role: b.role, accountType: b.account_type === 'agent' ? 'agent' : 'person', finance: b.finance === true });
  json(res, { user: publicUser(p) }, 201);
});

on('PATCH', '/api/admin/users/([a-z0-9._-]+)', async (req, res, m) => {
  const { user } = await requireAdmin(req);
  const b = await readJson(req);
  if (m[1] === user.username && b.disabled !== undefined) throw new HttpError(400, "You can't disable yourself.");
  const r = await updateProfile(m[1], (cur) => {
    const next = { ...cur };
    if (b.disabled !== undefined) next.disabled_at = b.disabled ? new Date().toISOString() : null;
    if (b.finance !== undefined) {
      const perms = new Set(cur.permissions || []);
      if (b.finance) perms.add('finance'); else perms.delete('finance');
      next.permissions = [...perms];
    }
    return next;
  });
  if (!r) throw new HttpError(404, 'Not found.');
  json(res, { id: m[1], disabled_at: r.disabled_at, finance: publicUser(r).finance });
});

// ------------------------------------------------------------------ agent push API (per-agent keys)
on('GET', '/api/agent/whoami', async (req, res) => {
  json(res, agentWhoami(await requireAgent(req)));
});
on('POST', '/api/agent/items', async (req, res) => json(res, await pushItems(await requireAgent(req), await readJson(req))));
on('POST', '/api/agent/files', async (req, res) => {
  const a = await requireAgent(req);
  let name = String(req.headers['x-filename'] || '');
  try { name = decodeURIComponent(name); } catch {}
  json(res, await storeAgentFile(a, String(req.headers['x-connector'] || ''), { name, buf: await readRaw(req, MAX_UPLOAD) }), 201);
});
on('POST', '/api/agent/status', async (req, res) => json(res, await reportStatus(await requireAgent(req), await readJson(req))));
on('GET', '/api/agent/actions', async (req, res) => json(res, { actions: await pendingActions(await requireAgent(req)) }));
on('POST', '/api/agent/actions/(\\d+)/result', async (req, res, m) => json(res, await actionResult(await requireAgent(req), idOf(m), await readJson(req))));
on('POST', '/api/agent/approvals', async (req, res) => json(res, await agentApproval(await requireAgent(req), await readJson(req)), 201));
on('POST', '/api/agent/briefs', async (req, res) => json(res, await agentBrief(await requireAgent(req), await readJson(req)), 201));

// ------------------------------------------------------------------ Valley (Fulfil) sync
// Finance code is loaded only when used, so the personal dashboard keeps working without a database.
const valley = () => import('./finance/sync.js');

// Errors from the sync can quote data; only sanitized text leaves these routes.
async function valleyRoute(res, fn, failure = 'The Valley sync hit an error; see Admin → Valley sync.') {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e.status === 400 || e.status === 404) throw new HttpError(e.status, e.message);
    // Only the scrubbed message is logged: no figures, names or connection strings.
    console.error('valley route error:', safeError(e));
    if (e.code === 'NO_DATABASE' || e.code === 'FINANCE_KEY' || e.code === 'NO_FULFIL_KEY' || e.code === 'NO_FULFIL_SUBDOMAIN') throw new HttpError(503, e.message);
    throw new HttpError(500, failure);
  }
}

// Vercel Cron calls these with "Authorization: Bearer $CRON_SECRET". They return no figures.
const CRON_JOBS = { 'fulfil-sync': 'runSync', 'fulfil-nightly': 'runNightly', 'fulfil-weekly': 'runWeekly' };
function requireCron(req) {
  const secret = process.env.CRON_SECRET || '';
  if (secret.length < 16) throw new HttpError(503, 'CRON_SECRET is not set.');
  if (!safeEqual(String(req.headers.authorization || ''), `Bearer ${secret}`)) throw new HttpError(401, 'Unauthorized.');
}
// Weekday-morning news (vercel.json "30 11 * * 1-5": 11:30 UTC = 6:30am Eastern in winter, 7:30am in summer).
on('GET', '/api/cron/news', async (req, res) => {
  requireCron(req);
  const r = await (await import('./news.js')).runNewsJob();
  json(res, r);
});
on('GET', '/api/cron/(fulfil-sync|fulfil-nightly|fulfil-weekly)', async (req, res, m) => {
  requireCron(req);
  await valleyRoute(res, async () => {
    // The schema first (needs only DATABASE_URL), so it exists even before the Fulfil and encryption keys are set.
    await (await import('./finance/db.js')).migrate();
    financeKey();
    const mod = await valley();
    const r = await mod[CRON_JOBS[m[1]]]({ deadline: Date.now() + 250e3 });
    json(res, { ok: r.ok, skipped: r.skipped || undefined, run: r.run, failed: r.failed?.length ? r.failed : undefined });
  });
});

// Admin: sync progress (models, phases, errors; never figures) and a manual run.
on('GET', '/api/admin/valley/sync', async (req, res) => {
  const { user } = await requireAdmin(req);
  requireFinance(user);
  await valleyRoute(res, async () => json(res, await (await valley()).syncStatus()));
});

on('POST', '/api/admin/valley/sync', async (req, res) => {
  const { user } = await requireAdmin(req);
  requireFinance(user);
  rateLimit(`valley-sync:${user.username}`, 6, 600);
  await valleyRoute(res, async () => {
    financeKey();
    const r = await (await valley()).runSync({ deadline: Date.now() + 250e3 });
    json(res, { ok: r.ok, skipped: r.skipped || undefined, run: r.run, failed: r.failed });
  });
});

// Admin: fetch Valley's whole history from Fulfil again (fields re-checked), then start a sync run straight away.
on('POST', '/api/admin/valley/resync', async (req, res) => {
  const { user } = await requireAdmin(req);
  requireFinance(user);
  rateLimit(`valley-sync:${user.username}`, 6, 600);
  await valleyRoute(res, async () => {
    financeKey();
    const mod = await valley();
    const reset = await mod.requestHistoryReload();
    const r = await mod.runSync({ deadline: Date.now() + 250e3 });
    json(res, { ok: r.ok, reset: reset.models, skipped: r.skipped || undefined, run: r.run, failed: r.failed });
  });
});

// ------------------------------------------------------------------ Valley dashboard pages (finance permission only)
// Agent accounts are read-only MCP logins: they get the Valley tools, not the web pages.
const pages = () => import('./finance/pages.js');
const PAGE_FAIL = 'Valley figures could not be loaded right now. Try again in a minute.';

async function financePerson(req) {
  const acct = await requireSession(req);
  requirePerson(acct.user);
  requireFinance(acct.user);
  return acct;
}

on('GET', '/api/valley/([a-z]+)', async (req, res, m) => {
  await financePerson(req);
  const p = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  await valleyRoute(res, async () => json(res, await (await pages()).page(m[1], p)), PAGE_FAIL);
});

// Admin: which ledger accounts are cash, AR, revenue, COGS… (drives the statements, cash and margin pages).
on('GET', '/api/admin/valley/accounts', async (req, res) => {
  const { user } = await requireAdmin(req);
  requireFinance(user);
  await valleyRoute(res, async () => {
    const { ready } = await import('./finance/queries.js');
    const ledger = await import('./finance/ledger.js');
    await ready();
    json(res, { categories: ledger.CATEGORIES, accounts: await ledger.accountList() });
  }, PAGE_FAIL);
});

on('PUT', '/api/admin/valley/accounts/(\\d+)', async (req, res, m) => {
  const { user } = await requireAdmin(req);
  requireFinance(user);
  const b = await readJson(req);
  await valleyRoute(res, async () => {
    const { ready } = await import('./finance/queries.js');
    const ledger = await import('./finance/ledger.js');
    await ready();
    await ledger.setCategory(idOf(m), b.category === undefined ? null : String(b.category), user.username);
    json(res, { ok: true });
  }, PAGE_FAIL);
});

// ------------------------------------------------------------------ "My dashboard" (Steve's page; any person can open theirs)
on('GET', '/api/my', async (req, res) => {
  const acct = await requireSession(req);
  requirePerson(acct.user);
  const keyNames = acct.user.settings?.key_accounts || [];
  const [glance, accounts] = await Promise.all([data.glance(acct), data.keyAccounts(acct)]);
  const cards = [];
  for (const name of keyNames) {
    const a = accounts.find((x) => x.name === name) || { name };
    cards.push({ ...a, mentions: (await data.search(acct, name, { limit: 3 })).map(({ id, title, source, at, snippet, type }) => ({ id, type, title, source, at, snippet })) });
  }
  const out = { user: { name: acct.user.name }, glance, key_accounts: cards, finance: hasFinance(acct.user) };
  if (out.finance) {
    try {
      out.valley = await (await pages()).valleySummary({ keyAccounts: keyNames });
    } catch (e) {
      if (!(e instanceof HttpError)) console.error('my dashboard valley error:', safeError(e));
      out.valley_error = e instanceof HttpError ? e.message : PAGE_FAIL;
    }
  }
  json(res, out);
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
  let path;
  try { path = new URL(req.url, 'http://x').pathname.replace(/\/+$/, '') || '/'; } catch { return json(res, { error: 'Bad request.' }, 400); }
  if (CORS_PATHS.test(path)) {
    // Claude's web client calls the MCP/OAuth endpoints cross-origin with bearer tokens (no cookies).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
    if (req.method === 'OPTIONS') return send(res, 204, '');
  }
  try {
    if (path !== '/api/health' && !path.startsWith('/api/cron/')) {
      if (process.env.VERCEL && !process.env.GITHUB_TOKEN) throw new HttpError(503, 'Setup needed: add GITHUB_TOKEN in Vercel (Settings → Environment Variables), then redeploy.');
      await bootstrap();
    }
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
    if (e.status === 409) return json(res, { error: e.message }, 409);
    console.error(e);
    // Say what went wrong (no secrets are in these messages) so problems can be fixed from the screen.
    return json(res, { error: `Something went wrong on our side: ${String(e.message || e).slice(0, 300)}` }, 500);
  }
}
