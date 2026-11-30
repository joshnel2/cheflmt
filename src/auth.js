// Sessions, CSRF, login rate limits, agent keys and MCP tokens.
import { q, one } from './db.js';
import { HttpError, parseCookies, setCookie, bearer, clientIp } from './http.js';
import {
  hashPassword, verifyPassword, needsRehash, DUMMY_HASH, randomToken, sha256, safeEqual,
  newUserKeys, unlockPrivateKey, sealForSession, openFromSession,
} from './crypto.js';

const SESSION_COOKIE = 'cc_session';
const SESSION_DAYS = 14;

export async function log(userId, actorType, actorId, action, detail = {}) {
  await q('INSERT INTO activity_log (user_id, actor_type, actor_id, action, detail) VALUES ($1,$2,$3,$4,$5)', [
    userId, actorType, actorId == null ? null : String(actorId), action, JSON.stringify(detail),
  ]);
}

// ---- rate limiting (fixed window, stored in Postgres so it works across serverless instances)
export async function rateLimit(key, max, windowSeconds) {
  const row = await one(
    `INSERT INTO rate_limits (key, count, window_start) VALUES ($1, 1, now())
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start < now() - make_interval(secs => $2) THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN rate_limits.window_start < now() - make_interval(secs => $2) THEN now() ELSE rate_limits.window_start END
     RETURNING count`,
    [key, windowSeconds],
  );
  if (row.count > max) throw new HttpError(429, 'Too many attempts. Wait a few minutes and try again.');
}

// ---- users
const USER_COLS = 'id, org_id, email, name, role, timezone, agent_name, layout, settings, disabled_at, created_at';

export async function getUser(id) {
  return one(`SELECT ${USER_COLS} FROM users WHERE id = $1 AND disabled_at IS NULL`, [id]);
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 12) throw new HttpError(400, 'Password must be at least 12 characters.');
}

export function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The sign-in name can be an email address or a simple username like "steven".
export function normalizeLogin(login) {
  const v = String(login || '').trim().toLowerCase();
  if (!/^([a-z0-9._-]{3,40}|[^@\s]+@[^@\s]+\.[^@\s]+)$/.test(v)) throw new HttpError(400, 'Enter an email address or a username (letters and numbers).');
  return v;
}

// passwordHash lets the first accounts be created from a pre-made hash (their keys are made at first sign-in).
export async function createUser({ orgId, email, name, password, passwordHash, role = 'user', agentName = 'Fred', timezone = 'America/New_York', layout = [], settings = {} }) {
  if (!passwordHash) validatePassword(password);
  email = normalizeLogin(email);
  timezone = timezone || 'America/New_York';
  if (!validTimezone(timezone)) throw new HttpError(400, `Unknown timezone "${timezone}". Use a name like America/New_York.`);
  const exists = await one('SELECT id FROM users WHERE email = $1', [email]);
  if (exists) throw new HttpError(409, 'A user with that email or username already exists.');
  const keys = passwordHash ? { public_key: null, private_key_enc: null, key_salt: null } : newUserKeys(password);
  return one(
    `INSERT INTO users (org_id, email, name, role, password_hash, agent_name, timezone, layout, settings, public_key, private_key_enc, key_salt)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${USER_COLS}`,
    [orgId, email, name, role, passwordHash || hashPassword(password), agentName, timezone, JSON.stringify(layout), JSON.stringify(settings),
      keys.public_key, keys.private_key_enc, keys.key_salt],
  );
}

// ---- sessions
export async function login(req, res, email, password) {
  email = String(email || '').trim().toLowerCase();
  password = String(password || '');
  const ip = clientIp(req);
  await rateLimit(`login:ip:${ip}`, 20, 15 * 60);
  await rateLimit(`login:email:${email}`, 8, 15 * 60);
  const user = await one('SELECT id, password_hash, disabled_at, public_key, private_key_enc, key_salt FROM users WHERE email = $1', [email]);
  const ok = verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok || user.disabled_at) {
    if (user) await log(user.id, 'user', user.id, 'login_failed', { ip });
    throw new HttpError(401, 'Username or password is incorrect.');
  }
  if (needsRehash(user.password_hash)) await q('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hashPassword(password)]);
  // Unlock this person's private key with their password (making their keys on the very first sign-in).
  let privateKey;
  if (!user.private_key_enc) {
    const keys = newUserKeys(password);
    await q('UPDATE users SET public_key = $2, private_key_enc = $3, key_salt = $4 WHERE id = $1', [user.id, keys.public_key, keys.private_key_enc, keys.key_salt]);
    privateKey = keys.private_key;
  } else {
    privateKey = unlockPrivateKey(user, password);
  }
  const token = randomToken('', 32);
  const csrf = randomToken('', 24);
  await q(
    `INSERT INTO sessions (id_hash, user_id, csrf, expires_at, ip, user_agent, key_enc)
     VALUES ($1,$2,$3, now() + make_interval(days => $4), $5, $6, $7)`,
    [sha256(token), user.id, csrf, SESSION_DAYS, ip, String(req.headers['user-agent'] || '').slice(0, 300), sealForSession(privateKey, token)],
  );
  await q('DELETE FROM sessions WHERE expires_at < now()');
  setCookie(req, res, SESSION_COOKIE, token, SESSION_DAYS * 86400);
  await log(user.id, 'user', user.id, 'login', { ip });
  return { userId: user.id, csrf };
}

export async function logout(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) await q('DELETE FROM sessions WHERE id_hash = $1', [sha256(token)]);
  setCookie(req, res, SESSION_COOKIE, '', 0);
}

export async function sessionFromReq(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const s = await one('SELECT user_id, csrf, key_enc FROM sessions WHERE id_hash = $1 AND expires_at > now()', [sha256(token)]);
  if (!s) return null;
  const user = await getUser(s.user_id);
  if (!user) return null;
  return {
    user,
    csrf: s.csrf,
    // The person's private key, available only to requests carrying their cookie.
    privateKey: () => {
      if (!s.key_enc) throw new HttpError(403, 'Sign out and sign in again to open files.');
      return openFromSession(s.key_enc, token);
    },
  };
}

// Every state-changing request made with a session cookie must echo the CSRF token in a header.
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

// ---- agent keys (push API)
export async function createAgentKey(userId, name, connectorIds) {
  const owned = await q('SELECT id FROM connectors WHERE user_id = $1 AND id = ANY($2::bigint[])', [userId, connectorIds]);
  if (!owned.length || owned.length !== connectorIds.length) throw new HttpError(400, 'Pick at least one of your own connectors.');
  const key = randomToken('cc_ak_', 32);
  const row = await one(
    'INSERT INTO agent_keys (user_id, name, prefix, key_hash, connector_ids) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, prefix, connector_ids, created_at',
    [userId, name, key.slice(0, 12), sha256(key), owned.map((r) => r.id)],
  );
  await log(userId, 'user', userId, 'agent_key_created', { key_id: row.id, connectors: row.connector_ids });
  return { ...row, key };
}

export async function requireAgent(req) {
  const token = bearer(req);
  if (!token || !token.startsWith('cc_ak_')) throw new HttpError(401, 'Missing agent API key.');
  const k = await one('SELECT id, user_id, name, connector_ids FROM agent_keys WHERE key_hash = $1 AND revoked_at IS NULL', [sha256(token)]);
  if (!k) throw new HttpError(401, 'Invalid or revoked agent API key.');
  const user = await getUser(k.user_id);
  if (!user) throw new HttpError(401, 'This key belongs to a disabled user.');
  await q('UPDATE agent_keys SET last_used_at = now() WHERE id = $1', [k.id]);
  await rateLimit(`agent:${k.id}`, 600, 60);
  return { key: k, user, connectorIds: k.connector_ids.map(Number) };
}

// ---- MCP tokens: OAuth access tokens and personal tokens
export async function createPersonalToken(userId, name) {
  const token = randomToken('cc_pt_', 32);
  const row = await one(
    `INSERT INTO api_tokens (user_id, kind, name, prefix, token_hash) VALUES ($1,'personal',$2,$3,$4) RETURNING id, name, prefix, created_at`,
    [userId, name, token.slice(0, 12), sha256(token)],
  );
  await log(userId, 'user', userId, 'mcp_token_created', { token_id: row.id });
  return { ...row, token };
}

export async function userFromAccessToken(token) {
  if (!token) return null;
  const t = await one(
    `SELECT id, user_id, kind FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    [sha256(token)],
  );
  if (!t) return null;
  const user = await getUser(t.user_id);
  if (!user) return null;
  await q('UPDATE api_tokens SET last_used_at = now() WHERE id = $1', [t.id]);
  return { user, tokenId: t.id, kind: t.kind };
}
