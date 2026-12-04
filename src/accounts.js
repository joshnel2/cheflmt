// People, sign-in, sessions, Claude tokens and agent keys. Everything is a small JSON file in the repo.
//
//   users/<username>/profile.json   name, role, agent name, layout, sources, key ring (sealed with their password)
//   auth/sessions/<hash>.json        a signed-in browser: the person's keys sealed with the cookie secret
//   auth/tokens/<hash>.json          a Claude connection (OAuth or personal token), keys sealed with the token
//   auth/agents/<hash>.json          which person an agent key belongs to
import * as repo from './repo.js';
import { HttpError, parseCookies, setCookie, bearer, clientIp } from './http.js';
import {
  verifyPasswordHash, randomToken, sha256, safeEqual, newKeyring, wrapKeys, unwrapKeys, sealKeysFor, openKeysFor,
  agentKeyFromToken,
} from './crypto.js';
import { DEFAULT_LAYOUT, STEVEN_ACCOUNTS } from './template.js';
import { PERSONAL_SOURCES } from './catalog.js';
import { FINANCE, requirePerson } from './finance/access.js';

const SESSION_COOKIE = 'cc_session';
const SESSION_DAYS = 14;
const day = 86400e3;

export const profilePath = (u) => `users/${u}/profile.json`;

// ---------------------------------------------------------------- the first accounts (only one-way hashes here)
const FIRST_ACCOUNTS = [
  {
    username: 'josh', name: 'Josh Nelson', role: 'admin', agent_name: 'Fred',
    password_hash: 'pbkdf2-sha256$210000$aM7FijL+DRY6YoMnEIKvXw==$pd/LadItqt0PgtBZznX5p9SljaI8+inkrN9y/OqYWIY=',
  },
  {
    username: 'steven', name: 'Steven Marlowe', role: 'user', agent_name: 'Fred',
    password_hash: 'pbkdf2-sha256$210000$zDATrtb866EG3slC1sKTtQ==$VMYZLElR9KgT72HHk4IvTFG11g6BB842SKMtmTtkPLs=',
    key_accounts: STEVEN_ACCOUNTS,
    layout: ['brief', 'messages', 'calendar', 'priority', 'todos', 'approvals'],
    connectors: PERSONAL_SOURCES,
    permissions: [FINANCE], // all of Valley's data
  },
];

// Changes to the first accounts after they were created. Each runs once per profile (profile_version); every step
// is safe to repeat.
const PROFILE_VERSION = 3;
export const connectorEntry = (c, now = new Date().toISOString()) => ({ slug: c.slug, label: c.label, scope: c.scope || 'work', system: c.system || null, status: 'waiting', last_push_at: null, last_error: null, push_count: 0, cursor: null, created_at: now });

// v3: the December source plan. Adds the sources a person seeded from the template doesn't have yet (by slug, so
// nothing existing is renamed or reset).
export function addMissingSources(cur, sources = PERSONAL_SOURCES) {
  const have = new Set((cur.connectors || []).map((c) => c.slug));
  const extra = sources.filter((s) => !have.has(s.slug)).map((s) => connectorEntry(s));
  return extra.length ? { ...cur, connectors: [...(cur.connectors || []), ...extra] } : cur;
}

function upgradeProfile(cur, a) {
  if ((cur.profile_version || 1) >= PROFILE_VERSION) return undefined;
  let next = { ...cur, profile_version: PROFILE_VERSION };
  if (next.permissions === undefined) next.permissions = a.permissions || [];
  if (next.kind === undefined) next.kind = 'person';
  // Valley is the sister company, not a customer: it isn't one of Steve's key accounts.
  if (a.username === 'steven' && Array.isArray(next.settings?.key_accounts)) {
    next.settings = { ...next.settings, key_accounts: next.settings.key_accounts.filter((x) => x !== 'Valley') };
  }
  if (a.username === 'steven') next = addMissingSources(next);
  return next;
}

let booted = null;
export function bootstrap() {
  if (!booted) {
    booted = (async () => {
      for (const a of FIRST_ACCOUNTS) {
        await repo.updateJson(profilePath(a.username), (cur) => (cur ? upgradeProfile(cur, a) : newProfile(a)));
      }
    })().catch((e) => { booted = null; throw e; });
  }
  return booted;
}

function newProfile({ username, name, role = 'user', kind = 'person', permissions = [], agent_name = 'Fred', timezone = 'America/New_York', layout, key_accounts = [], connectors = [], password_hash = null, keyring = null }) {
  const now = new Date().toISOString();
  return {
    username, name, role, kind, permissions, agent_name, timezone,
    profile_version: PROFILE_VERSION,
    layout: kind === 'agent' ? [] : layout || DEFAULT_LAYOUT,
    settings: { key_accounts, auto_approve: [] },
    connectors: connectors.map((c) => connectorEntry(c, now)),
    agent_keys: [],
    tokens: [],
    keyring,
    password_hash,
    created_at: now,
    disabled_at: null,
  };
}

// ---------------------------------------------------------------- validation
export function normalizeUsername(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(s)) throw new HttpError(400, 'Usernames are 3-40 letters, numbers, dots, dashes or underscores.');
  return s;
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
}

export function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// Public view of a profile (never the key ring or hashes).
export function publicUser(p) {
  return {
    id: p.username, username: p.username, name: p.name, role: p.role, kind: p.kind || 'person', agent_name: p.agent_name, timezone: p.timezone, layout: p.layout, settings: p.settings,
    finance: !p.disabled_at && (p.role === 'admin' || (p.permissions || []).includes(FINANCE)),
  };
}

export async function getProfile(username) {
  const r = await repo.getJson(profilePath(username));
  return r ? r.value : null;
}

export const updateProfile = (username, fn) => repo.updateJson(profilePath(username), (cur) => (cur ? fn(cur) : undefined));

export async function listProfiles() {
  const names = await repo.list('users');
  const out = [];
  for (const n of names) {
    const p = await getProfile(n);
    if (p) out.push(p);
  }
  return out;
}

// accountType 'agent': a read-only service login for an assistant (e.g. Fred, Valley Agent). It only ever sees the
// Valley tools, can't be an admin, and has no sources, agent keys or personal windows.
export async function createUser({ username, name, password, role = 'user', agentName = 'Fred', timezone = 'America/New_York', accountType = 'person', finance = false }) {
  username = normalizeUsername(username);
  validatePassword(password);
  if (!validTimezone(timezone || 'America/New_York')) throw new HttpError(400, `Unknown timezone "${timezone}". Use a name like America/New_York.`);
  const agent = accountType === 'agent';
  const { keyring } = newKeyring(password);
  const profile = newProfile({
    username, name: String(name || username).slice(0, 100), role: !agent && role === 'admin' ? 'admin' : 'user',
    kind: agent ? 'agent' : 'person', permissions: agent || finance ? [FINANCE] : [],
    agent_name: String(agent ? name || agentName : agentName || 'Fred').slice(0, 40), timezone: timezone || 'America/New_York', keyring,
  });
  let created = false;
  await repo.updateJson(profilePath(username), (cur) => {
    if (cur) return undefined;
    created = true;
    return profile;
  });
  if (!created) throw new HttpError(409, 'That username is taken.');
  return profile;
}

// ---------------------------------------------------------------- rate limits (per server instance)
const hits = new Map();
export function rateLimit(key, max, windowSeconds) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.start > windowSeconds * 1000) hits.set(key, { start: now, n: 1 });
  else if (++h.n > max) throw new HttpError(429, 'Too many attempts. Wait a few minutes and try again.');
  if (hits.size > 5000) hits.clear();
}

// ---------------------------------------------------------------- sign in / sessions
export async function login(req, res, username, password) {
  const ip = clientIp(req);
  username = String(username || '').trim().toLowerCase();
  password = String(password || '');
  rateLimit(`login:ip:${ip}`, 20, 900);
  rateLimit(`login:user:${username}`, 8, 900);
  await bootstrap();
  const p = /^[a-z0-9][a-z0-9._-]{2,39}$/.test(username) ? await getProfile(username) : null;
  const fail = () => new HttpError(401, 'Username or password is incorrect.');
  if (!p || p.disabled_at) throw fail();
  let keys;
  if (p.keyring) {
    try { keys = unwrapKeys(p.keyring, password); } catch { throw fail(); }
  } else {
    // First sign-in: check the built-in hash, then make this person's key ring from their password.
    if (!verifyPasswordHash(password, p.password_hash)) throw fail();
    const made = newKeyring(password);
    keys = made.keys;
    await updateProfile(username, (cur) => ({ ...cur, keyring: cur.keyring || made.keyring, password_hash: null }));
    const fresh = await getProfile(username);
    if (fresh.keyring.public_key !== made.keyring.public_key) keys = unwrapKeys(fresh.keyring, password); // another sign-in won the race
  }
  const token = randomToken('', 32);
  const csrf = randomToken('', 24);
  await repo.putJson(`auth/sessions/${sha256(token)}.json`, {
    user: username, csrf, keys: sealKeysFor(keys, token), expires_at: new Date(Date.now() + SESSION_DAYS * day).toISOString(), ip,
  }, null);
  setCookie(req, res, SESSION_COOKIE, token, SESSION_DAYS * 86400);
  return { csrf, username };
}

export async function logout(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) await repo.remove(`auth/sessions/${sha256(token)}.json`);
  setCookie(req, res, SESSION_COOKIE, '', 0);
}

// The signed-in person: { user (profile), keys, csrf }. keys unlock their data for this request only.
export async function sessionFromReq(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token || token.length > 100) return null;
  const s = await repo.getJson(`auth/sessions/${sha256(token)}.json`);
  if (!s) return null;
  if (new Date(s.value.expires_at) < new Date()) {
    await repo.remove(`auth/sessions/${sha256(token)}.json`).catch(() => {});
    return null;
  }
  const user = await getProfile(s.value.user);
  if (!user || user.disabled_at) return null;
  let keys;
  try { keys = openKeysFor(s.value.keys, token); } catch { return null; }
  return { user, keys, csrf: s.value.csrf };
}

export async function requireSession(req, { csrf = req.method !== 'GET' && req.method !== 'HEAD' } = {}) {
  const s = await sessionFromReq(req);
  if (!s) throw new HttpError(401, 'Please sign in.');
  if (csrf && !safeEqual(req.headers['x-csrf-token'] || '', s.csrf)) throw new HttpError(403, 'Security check failed. Reload the page and try again.');
  return s;
}

export async function requireAdmin(req) {
  const s = await requireSession(req);
  if (s.user.role !== 'admin') throw new HttpError(403, 'Admins only.');
  return s;
}

export async function changePassword(acct, current, next) {
  validatePassword(next);
  try { unwrapKeys(acct.user.keyring, current); } catch { throw new HttpError(400, 'Current password is incorrect.'); }
  const wrapped = wrapKeys(acct.keys, next); // same keys, new lock: every file stays readable
  await updateProfile(acct.user.username, (cur) => ({ ...cur, keyring: { public_key: cur.keyring.public_key, ...wrapped } }));
}

// ---------------------------------------------------------------- Claude tokens (personal tokens and OAuth access tokens)
export async function issueToken(acct, { kind, name = null, clientId = null, ttlSeconds = null }) {
  const token = randomToken(kind === 'personal' ? 'cc_pt_' : 'cc_at_', 32);
  const hash = sha256(token);
  await repo.putJson(`auth/tokens/${hash}.json`, {
    user: acct.user.username, kind, name, client_id: clientId, keys: sealKeysFor(acct.keys, token),
    expires_at: ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null, created_at: new Date().toISOString(),
  }, null);
  if (kind === 'personal') {
    await updateProfile(acct.user.username, (cur) => ({
      ...cur, tokens: [...(cur.tokens || []), { id: hash.slice(0, 12), hash, kind, name, created_at: new Date().toISOString() }],
    }));
  }
  return { token, id: hash.slice(0, 12) };
}

export async function revokeToken(username, id) {
  const p = await getProfile(username);
  const t = (p.tokens || []).find((x) => x.id === id);
  if (!t) throw new HttpError(404, 'Not found.');
  if (t.hash) await repo.remove(`auth/tokens/${t.hash}.json`); // OAuth connections are cut off by removing the entry below
  await updateProfile(username, (cur) => ({ ...cur, tokens: (cur.tokens || []).filter((x) => x.id !== id) }));
}

export function hasConnection(user, t) {
  const list = user.tokens || [];
  return t.kind === 'oauth' ? list.some((x) => x.kind === 'oauth' && x.client_id === t.client_id) : list.some((x) => x.hash && x.kind === 'personal');
}

export async function recordOAuthConnection(username, clientId, clientName) {
  await updateProfile(username, (cur) => {
    if ((cur.tokens || []).some((x) => x.kind === 'oauth' && x.client_id === clientId)) return cur;
    return { ...cur, tokens: [...(cur.tokens || []), { id: sha256(clientId).slice(0, 12), kind: 'oauth', name: clientName || 'Claude app', client_id: clientId, created_at: new Date().toISOString() }] };
  });
}

// For the MCP endpoint: bearer token -> { user, keys }.
export async function accountFromToken(token) {
  if (!token || token.length > 100 || !/^cc_(pt|at)_/.test(token)) return null;
  const t = await repo.getJson(`auth/tokens/${sha256(token)}.json`);
  if (!t) return null;
  if (t.value.expires_at && new Date(t.value.expires_at) < new Date()) return null;
  const user = await getProfile(t.value.user);
  if (!user || user.disabled_at) return null;
  if (!hasConnection(user, t.value)) return null; // disconnected in Settings
  try {
    return { user, keys: openKeysFor(t.value.keys, token) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- agent keys
export async function createAgentKey(acct, name, slugs) {
  requirePerson(acct.user);
  const own = new Set(acct.user.connectors.map((c) => c.slug));
  const picked = [...new Set((slugs || []).map(String))];
  if (!picked.length || !picked.every((s) => own.has(s))) throw new HttpError(400, 'Pick at least one of your own sources.');
  const token = randomToken('cc_ak_', 32);
  const hash = sha256(token);
  await repo.putJson(`auth/agents/${hash}.json`, { user: acct.user.username }, null);
  const entry = { id: hash.slice(0, 12), hash, name: String(name || 'Agent').slice(0, 80), prefix: token.slice(0, 12), connectors: picked, created_at: new Date().toISOString(), last_used_at: null, revoked_at: null };
  await updateProfile(acct.user.username, (cur) => ({ ...cur, agent_keys: [...(cur.agent_keys || []), entry] }));
  return { ...entry, key: token, secret: agentKeyFromToken(token) };
}

export async function revokeAgentKey(username, id) {
  const p = await getProfile(username);
  const k = (p.agent_keys || []).find((x) => x.id === id && !x.revoked_at);
  if (!k) throw new HttpError(404, 'Not found.');
  await repo.remove(`auth/agents/${k.hash}.json`);
  await updateProfile(username, (cur) => ({ ...cur, agent_keys: cur.agent_keys.map((x) => (x.id === id ? { ...x, revoked_at: new Date().toISOString() } : x)) }));
}

// For the push API: bearer key -> { user, key, slugs, secret }.
export async function requireAgent(req) {
  const token = bearer(req);
  if (!token || !token.startsWith('cc_ak_') || token.length > 100) throw new HttpError(401, 'Missing agent API key.');
  const hash = sha256(token);
  const a = await repo.getJson(`auth/agents/${hash}.json`);
  if (!a) throw new HttpError(401, 'Invalid or revoked agent API key.');
  const user = await getProfile(a.value.user);
  const key = user && (user.agent_keys || []).find((k) => k.hash === hash && !k.revoked_at);
  if (!user || !key || user.disabled_at) throw new HttpError(401, 'Invalid or revoked agent API key.');
  rateLimit(`agent:${hash}`, 600, 60);
  return { user, key, slugs: key.connectors, secret: agentKeyFromToken(token) };
}
