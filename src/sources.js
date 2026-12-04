// "Connect a source": the accounts a person links on /connect (Apple iCloud, Yahoo, Google, Microsoft 365), the
// forwarding address for voicemail/LinkedIn mail, and per-Mac keys for the Messages helper.
//
// Secrets (app-specific passwords, OAuth refresh tokens):
//   - are encrypted on the server with AES-256-GCM under a key derived from the SOURCE_CREDENTIALS_KEY env var,
//     bound to the person and provider, and stored as ciphertext only (users/<name>/sources/<provider>.enc);
//   - are never sent back to the browser, never logged, never put in the profile, and never shown to Claude (MCP) or
//     agents: they only see whether a source is connected;
//   - can't be saved at all when SOURCE_CREDENTIALS_KEY is missing or malformed ("Setup needed").
// Every connect, replace and disconnect is written to the person's source audit log (who, source, when; no secret).
import crypto from 'node:crypto';
import tls from 'node:tls';
import * as repo from './repo.js';
import { HttpError } from './http.js';
import { updateProfile, connectorEntry, getProfile, createAgentKey, revokeAgentKey } from './accounts.js';
import { connectorView } from './ingest.js';
import { PERSONAL_SOURCES } from './catalog.js';
import { safeEqual, randomToken } from './crypto.js';

export const PROVIDERS = {
  apple: {
    label: 'Apple iCloud', kind: 'password', covers: ['icloud-calendar', 'marlowe-family-calendar', 'apple-contacts'],
    blurb: 'Calendar, the shared Marlowe Family calendar and Contacts.',
    help: 'Use an app-specific password from account.apple.com → Sign-In and Security → App-Specific Passwords. Never your Apple ID password.',
  },
  yahoo: {
    label: 'Yahoo Mail', kind: 'password', covers: ['yahoo'],
    blurb: 'Yahoo Mail, read-only.',
    help: 'Use an app password from Yahoo Account Security → Generate app password. Never your Yahoo password.',
  },
  google: {
    label: 'Gmail and Google Calendar', kind: 'oauth', covers: ['gmail', 'google-calendar'],
    blurb: 'Gmail, Google Calendar and Google Contacts, read-only.',
  },
  microsoft: {
    label: 'Microsoft 365', kind: 'oauth', covers: ['outlook-work', 'outlook-calendar', 'teams', 'sharepoint'],
    blurb: 'Outlook mail and calendar, Teams chats and SharePoint files, read-only.',
  },
};
const AUDIT_MAX = 100;

// ---------------------------------------------------------------- the server key
// 32 bytes, as 64 hex characters or base64. Anything else counts as missing (and nothing is saved).
function masterKey() {
  const raw = String(process.env.SOURCE_CREDENTIALS_KEY || '').trim();
  if (!raw) return { key: null, reason: 'missing' };
  let buf = null;
  if (/^[0-9a-f]{64}$/i.test(raw)) buf = Buffer.from(raw, 'hex');
  else if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(raw)) buf = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf && buf.length === 32 ? { key: buf, reason: null } : { key: null, reason: 'invalid' };
}
export function setupStatus() {
  const { key, reason } = masterKey();
  return key
    ? { ready: true }
    : { ready: false, reason, message: reason === 'missing'
      ? 'Setup needed: SOURCE_CREDENTIALS_KEY is not set on the server, so connections cannot be saved yet.'
      : 'Setup needed: SOURCE_CREDENTIALS_KEY is set but is not a 32-byte key (64 hex characters or base64), so connections cannot be saved yet.' };
}
function subKey(purpose) {
  const { key } = masterKey();
  if (!key) throw new HttpError(503, setupStatus().message);
  return Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), `cheflmt ${purpose} v1`, 32));
}

const credPath = (username, provider) => `users/${username}/sources/${provider}.enc`;
const aad = (username, provider) => Buffer.from(`cheflmt-source:${username}:${provider}`);

function encrypt(username, provider, value) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', subKey('source credentials'), iv);
  c.setAAD(aad(username, provider));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(value))), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), ct]);
}
function decrypt(username, provider, buf) {
  try {
    if (buf[0] !== 1) throw new Error('version');
    const d = crypto.createDecipheriv('aes-256-gcm', subKey('source credentials'), buf.subarray(1, 13));
    d.setAAD(aad(username, provider));
    d.setAuthTag(buf.subarray(13, 29));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(29)), d.final()]).toString('utf8'));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(409, 'The saved connection could not be unlocked (the server key may have changed). Replace it to connect again.');
  }
}

async function readCredential(username, provider) {
  const r = await repo.get(credPath(username, provider));
  return r ? decrypt(username, provider, r.buf) : null;
}
async function writeCredential(username, provider, value) {
  const sealed = encrypt(username, provider, value);
  for (let i = 0; i < 4; i++) {
    const cur = await repo.get(credPath(username, provider));
    try { await repo.put(credPath(username, provider), sealed, cur ? cur.sha : null); return; } catch (e) { if (!(e instanceof repo.Conflict) || i === 3) throw e; }
  }
}

// ---------------------------------------------------------------- profile metadata (no secrets) + audit
export function maskAccount(v) {
  const s = String(v || '').trim();
  const at = s.indexOf('@');
  if (at < 1) return s ? `${s[0]}•••` : null;
  return `${s[0]}•••${s.slice(at)}`;
}

async function record(user, provider, action, patch) {
  const at = new Date().toISOString();
  await updateProfile(user.username, (cur) => {
    const conns = { ...(cur.source_connections || {}) };
    if (patch === null) delete conns[provider];
    else if (patch !== undefined) conns[provider] = { ...(conns[provider] || {}), ...patch };
    const audit = action ? [{ at, who: user.username, provider, action }, ...(cur.source_audit || [])].slice(0, AUDIT_MAX) : cur.source_audit || [];
    return { ...cur, source_connections: conns, source_audit: audit };
  });
}

// Make sure the sources a connection feeds exist on the profile (added by slug; nothing renamed).
async function ensureSources(user, slugs) {
  await updateProfile(user.username, (cur) => {
    const have = new Set((cur.connectors || []).map((c) => c.slug));
    const add = PERSONAL_SOURCES.filter((s) => slugs.includes(s.slug) && !have.has(s.slug)).map((s) => connectorEntry(s));
    return add.length ? { ...cur, connectors: [...(cur.connectors || []), ...add] } : cur;
  });
}

// ---------------------------------------------------------------- what the page (and Claude) may see
function oauthConfig(provider) {
  const env = process.env;
  if (provider === 'google') {
    return {
      id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET,
      auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
      scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/contacts.readonly',
      extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    };
  }
  const tenant = /^[A-Za-z0-9.-]{1,100}$/.test(env.MICROSOFT_TENANT || '') ? env.MICROSOFT_TENANT : 'common';
  return {
    id: env.MICROSOFT_CLIENT_ID, secret: env.MICROSOFT_CLIENT_SECRET,
    auth: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`, token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    scope: 'openid email offline_access User.Read Mail.Read Calendars.Read Contacts.Read Chat.Read Files.Read.All Sites.Read.All',
    extra: { prompt: 'select_account' },
  };
}
const oauthReady = (provider) => { const c = oauthConfig(provider); return !!(c.id && c.secret); };

function forwardingAddress() {
  const v = String(process.env.SOURCE_FORWARDING_ADDRESS || '').trim();
  return /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/.test(v) ? v : null;
}

function sourceRows(user, slugs) {
  return (user.connectors || []).filter((c) => slugs.includes(c.slug)).map((c) => {
    const v = connectorView(c);
    return { slug: c.slug, label: c.label, scope: c.scope, status: v.status, last_push_at: c.last_push_at || null, items: c.push_count || 0, last_error: v.last_error };
  });
}

// For the /connect page: connection status, never a secret.
export function connectPage(user) {
  const setup = setupStatus();
  const conns = user.source_connections || {};
  const providers = Object.entries(PROVIDERS).map(([id, p]) => {
    const c = conns[id];
    const available = p.kind === 'oauth' ? oauthReady(id) : true;
    return {
      id, label: p.label, kind: p.kind, blurb: p.blurb, help: p.help || null, covers: p.covers,
      state: !setup.ready ? 'setup_needed' : !available ? 'coming_soon' : c ? 'connected' : 'not_connected',
      connected: !!c, connected_at: c?.connected_at || null, updated_at: c?.updated_at || null, account: c?.account_hint || null,
      last_test_at: c?.last_test_at || null, last_test_ok: c?.last_test_ok ?? null, last_test_message: c?.last_test_message || null,
      sources: sourceRows(user, p.covers),
    };
  });
  const fwd = forwardingAddress();
  const macKeys = (user.agent_keys || []).filter((k) => !k.revoked_at && k.connectors.length === 1 && k.connectors[0] === 'imessage')
    .map(({ id, name, prefix, created_at, last_used_at }) => ({ id, name, prefix, created_at, last_used_at }));
  return {
    setup,
    providers,
    forwarding: { address: fwd, state: fwd ? 'ready' : 'setup_needed', sources: sourceRows(user, ['voicemail', 'linkedin']) },
    imessage: { keys: macKeys, sources: sourceRows(user, ['imessage']) },
    audit: (user.source_audit || []).slice(0, 25),
  };
}

// For Claude (MCP list_source_status): sources and whether each account is connected. No credentials, no account names.
export function sourceStatus(user) {
  const conns = user.source_connections || {};
  return {
    sources: (user.connectors || []).map((c) => {
      const v = connectorView(c);
      return { slug: c.slug, label: c.label, scope: c.scope, system: c.system || null, status: v.status, last_push_at: c.last_push_at || null, items: c.push_count || 0, last_error: v.last_error, cursor: c.cursor ?? null };
    }),
    connections: Object.entries(PROVIDERS).map(([id, p]) => ({
      provider: id, label: p.label, covers: p.covers, connected: !!conns[id], connected_at: conns[id]?.connected_at || null,
      last_test_at: conns[id]?.last_test_at || null, last_test_ok: conns[id]?.last_test_ok ?? null,
    })),
    note: 'Status only. Passwords and tokens are kept encrypted on the server and are never shown to Claude or agents.',
  };
}

// ---------------------------------------------------------------- app passwords (Apple, Yahoo)
function provider(id) {
  const p = PROVIDERS[id];
  if (!p) throw new HttpError(404, 'Unknown source.');
  return p;
}

export async function savePassword(user, id, body) {
  const p = provider(id);
  if (p.kind !== 'password') throw new HttpError(400, `${p.label} connects with "Sign in with", not a password.`);
  const setup = setupStatus();
  if (!setup.ready) throw new HttpError(503, setup.message);
  const email = String(body?.email || '').trim().toLowerCase();
  const secret = String(body?.password || '').replace(/\s+/g, '');
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,}$/.test(email)) throw new HttpError(400, 'Enter the email address of the account.');
  if (secret.length < 8 || secret.length > 64 || !/^[\x21-\x7e]+$/.test(secret)) throw new HttpError(400, 'Enter the app-specific password (letters and dashes, as shown by the provider).');
  const existed = !!(user.source_connections || {})[id];
  const now = new Date().toISOString();
  await writeCredential(user.username, id, { v: 1, provider: id, email, secret, saved_at: now });
  await ensureSources(user, p.covers);
  await record(user, id, existed ? 'replace' : 'connect', {
    provider: id, connected_at: existed ? user.source_connections[id].connected_at : now, updated_at: now, connected_by: user.username,
    account_hint: maskAccount(email), last_test_at: null, last_test_ok: null, last_test_message: null,
  });
  return { ok: true, provider: id, connected_at: existed ? user.source_connections[id].connected_at : now, replaced: existed };
}

const CALDAV_BODY = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>';

// One PROPFIND against iCloud CalDAV. Only the status code is used: nothing from the account is read or kept.
export async function testApple(cred, fetchImpl = fetch) {
  const auth = `Basic ${Buffer.from(`${cred.email}:${cred.secret}`).toString('base64')}`;
  let url = 'https://caldav.icloud.com/';
  for (let hop = 0; hop < 3; hop++) {
    const r = await fetchImpl(url, {
      method: 'PROPFIND', redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { Authorization: auth, Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }, body: CALDAV_BODY,
    });
    try { await r.body?.cancel?.(); } catch {}
    if (r.status === 207 || r.status === 200) return { ok: true, message: 'Apple accepted the sign-in (iCloud Calendar answered).' };
    if (r.status === 401 || r.status === 403) return { ok: false, message: 'Apple did not accept this email and app-specific password.' };
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null;
    let next = null;
    try { next = loc ? new URL(loc, url) : null; } catch {}
    if (!next || next.protocol !== 'https:' || !/(^|\.)icloud\.com$/i.test(next.hostname)) return { ok: false, message: `Apple answered with HTTP ${r.status}.` };
    url = next.href;
  }
  return { ok: false, message: 'Apple redirected too many times.' };
}

const imapQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// IMAP LOGIN then LOGOUT against Yahoo. No mailbox is opened.
export function testYahoo(cred, { host = 'imap.mail.yahoo.com', port = 993, connect = tls.connect } = {}) {
  return new Promise((resolve) => {
    let buf = '';
    let stage = 0;
    let done = false;
    let sock;
    const finish = (r) => { if (done) return; done = true; try { sock?.end(); sock?.destroy(); } catch {} resolve(r); };
    try {
      sock = connect({ host, port, servername: host });
    } catch {
      return finish({ ok: false, message: 'Could not reach Yahoo Mail.' });
    }
    sock.setTimeout?.(10000, () => finish({ ok: false, message: 'Yahoo Mail did not answer in time.' }));
    sock.on('error', () => finish({ ok: false, message: 'Could not reach Yahoo Mail.' }));
    sock.on('close', () => finish({ ok: false, message: 'Yahoo Mail closed the connection.' }));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length > 65536) return finish({ ok: false, message: 'Unexpected answer from Yahoo Mail.' });
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (stage === 0 && line.startsWith('* ')) {
          stage = 1;
          sock.write(`a1 LOGIN ${imapQuote(cred.email)} ${imapQuote(cred.secret)}\r\n`);
        } else if (stage === 1 && line.startsWith('a1 ')) {
          stage = 2;
          const ok = /^a1 OK/i.test(line);
          try { sock.write('a2 LOGOUT\r\n'); } catch {}
          finish(ok ? { ok: true, message: 'Yahoo accepted the sign-in.' } : { ok: false, message: 'Yahoo did not accept this email and app password.' });
        }
      }
    });
  });
}

// ---------------------------------------------------------------- OAuth (Google, Microsoft): read-only scopes
const b64u = (s) => Buffer.from(s).toString('base64url');
function sign(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${crypto.createHmac('sha256', subKey('connect oauth state')).update(body).digest('base64url')}`;
}
function verify(state) {
  const [body, mac] = String(state || '').split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', subKey('connect oauth state')).update(body).digest('base64url');
  if (!safeEqual(mac, want)) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}
export const STATE_COOKIE = 'cc_connect';

export function oauthStart(user, id, origin) {
  const p = provider(id);
  if (p.kind !== 'oauth') throw new HttpError(400, 'This source connects with an app password.');
  const setup = setupStatus();
  if (!setup.ready) throw new HttpError(503, setup.message);
  if (!oauthReady(id)) throw new HttpError(503, `${p.label} sign-in is coming soon (its app registration is not set up on the server yet).`);
  const c = oauthConfig(id);
  const nonce = randomToken('', 18);
  const state = sign({ u: user.username, p: id, n: nonce, exp: Date.now() + 10 * 60e3 });
  const q = new URLSearchParams({ client_id: c.id, response_type: 'code', redirect_uri: `${origin}/api/connect/${id}/callback`, scope: c.scope, state, ...c.extra });
  return { url: `${c.auth}?${q}`, nonce };
}

function emailFromIdToken(t) {
  try { const p = JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString('utf8')); return p.email || p.preferred_username || null; } catch { return null; }
}

async function tokenRequest(id, params, fetchImpl) {
  const c = oauthConfig(id);
  let r;
  try {
    r = await fetchImpl(c.token, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }).toString(),
    });
  } catch {
    return { ok: false, error: 'unreachable' };
  }
  let j = {};
  try { j = await r.json(); } catch {}
  return r.ok ? { ok: true, json: j } : { ok: false, error: String(j.error || `http_${r.status}`).replace(/[^a-z0-9_]/gi, '').slice(0, 60) };
}

// Returns the /connect query string to land on. Never throws with provider details.
export async function oauthCallback(user, id, query, cookieNonce, origin, fetchImpl = fetch) {
  const p = provider(id);
  if (p.kind !== 'oauth') return 'error=unknown';
  if (!setupStatus().ready) return 'error=setup';
  const st = verify(query.get('state'));
  if (!st || st.p !== id || st.u !== user.username || st.exp < Date.now() || !cookieNonce || !safeEqual(st.n, cookieNonce)) return `error=state&provider=${id}`;
  if (query.get('error')) return `error=denied&provider=${id}`;
  const code = query.get('code');
  if (!code || code.length > 4096) return `error=denied&provider=${id}`;
  const t = await tokenRequest(id, { grant_type: 'authorization_code', code, redirect_uri: `${origin}/api/connect/${id}/callback` }, fetchImpl);
  if (!t.ok) return `error=token&provider=${id}`;
  if (!t.json.refresh_token) return `error=no_refresh&provider=${id}`;
  const existed = !!(user.source_connections || {})[id];
  const now = new Date().toISOString();
  await writeCredential(user.username, id, { v: 1, provider: id, refresh_token: String(t.json.refresh_token), scope: String(t.json.scope || oauthConfig(id).scope), saved_at: now });
  await ensureSources(user, p.covers);
  await record(user, id, existed ? 'replace' : 'connect', {
    provider: id, connected_at: existed ? user.source_connections[id].connected_at : now, updated_at: now, connected_by: user.username,
    account_hint: maskAccount(emailFromIdToken(t.json.id_token)), last_test_at: now, last_test_ok: true, last_test_message: 'Signed in.',
  });
  return `connected=${id}`;
}

// ---------------------------------------------------------------- test / disconnect
export async function testConnection(user, id, { fetchImpl = fetch, imap = {} } = {}) {
  const p = provider(id);
  const setup = setupStatus();
  if (!setup.ready) throw new HttpError(503, setup.message);
  if (!(user.source_connections || {})[id]) throw new HttpError(404, `${p.label} is not connected.`);
  const cred = await readCredential(user.username, id);
  if (!cred) throw new HttpError(404, `${p.label} is not connected. Connect it again.`);
  let result;
  try {
    if (id === 'apple') result = await testApple(cred, fetchImpl);
    else if (id === 'yahoo') result = await testYahoo(cred, imap);
    else {
      const t = await tokenRequest(id, { grant_type: 'refresh_token', refresh_token: cred.refresh_token }, fetchImpl);
      if (t.ok && t.json.refresh_token && t.json.refresh_token !== cred.refresh_token) {
        await writeCredential(user.username, id, { ...cred, refresh_token: String(t.json.refresh_token), saved_at: new Date().toISOString() });
      }
      result = t.ok ? { ok: true, message: `${p.label} accepted the saved sign-in.` }
        : { ok: false, message: t.error === 'invalid_grant' ? `${p.label} no longer accepts the saved sign-in. Sign in again.` : `${p.label} did not accept the saved sign-in (${t.error}).` };
    }
  } catch {
    result = { ok: false, message: `Could not reach ${p.label}.` };
  }
  await record(user, id, null, { last_test_at: new Date().toISOString(), last_test_ok: result.ok, last_test_message: result.message });
  return { provider: id, ok: result.ok, message: result.message };
}

export async function disconnect(user, id, fetchImpl = fetch) {
  const p = provider(id);
  if (!(user.source_connections || {})[id]) throw new HttpError(404, `${p.label} is not connected.`);
  // Best effort: tell Google to drop the token too (needs the server key to read it).
  if (id === 'google' && setupStatus().ready) {
    try {
      const cred = await readCredential(user.username, id);
      if (cred?.refresh_token) {
        await fetchImpl('https://oauth2.googleapis.com/revoke', { method: 'POST', signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: cred.refresh_token }).toString() })
          .then((r) => r.body?.cancel?.()).catch(() => {});
      }
    } catch {}
  }
  await repo.remove(credPath(user.username, id));
  await record(user, id, 'disconnect', null);
  return { ok: true, provider: id };
}

// ---------------------------------------------------------------- Messages helper on a Mac: one key per device
// The key can only push to "imessage". It is shown once; only its hash is kept.
export async function createMacKey(acct, device) {
  const name = `Mac: ${String(device || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Mac'}`;
  await ensureSources(acct.user, ['imessage']);
  const user = await getProfile(acct.user.username);
  const k = await createAgentKey({ ...acct, user }, name, ['imessage']);
  await record(user, 'imessage', 'connect', undefined);
  return k;
}

export async function revokeMacKey(user, id) {
  const k = (user.agent_keys || []).find((x) => x.id === id && !x.revoked_at && x.connectors.length === 1 && x.connectors[0] === 'imessage');
  if (!k) throw new HttpError(404, 'Not found.');
  await revokeAgentKey(user.username, id);
  await record(user, 'imessage', 'disconnect', undefined);
  return { ok: true };
}
