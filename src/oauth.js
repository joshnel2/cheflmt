// Minimal OAuth 2.1 server for the MCP endpoint, so Claude (web, desktop, phone) can connect as a custom connector:
// dynamic client registration, PKCE (S256), rotating refresh tokens. Everything is a small file in the repo, and the
// person's keys travel sealed with the code/token secret (the repo never sees them in the clear).
import crypto from 'node:crypto';
import * as repo from './repo.js';
import { HttpError, json, html, redirect, readForm, baseUrl, escapeHtml, clientIp } from './http.js';
import { sessionFromReq, rateLimit, getProfile, issueToken, hasConnection, recordOAuthConnection } from './accounts.js';
import { randomToken, sha256, safeEqual, sealKeysFor, openKeysFor } from './crypto.js';

const ACCESS_TTL = 3600;          // 1 hour
const REFRESH_TTL = 60 * 86400;   // 60 days

export function protectedResource(req, res) {
  const base = baseUrl(req);
  json(res, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['mcp'], resource_name: 'Dashboard' });
}

export function authServerMetadata(req, res) {
  const base = baseUrl(req);
  json(res, {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp'],
  });
}

function okRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export async function register(req, res) {
  rateLimit(`oauth-register:${clientIp(req)}`, 20, 3600);
  const body = await readForm(req);
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
    return json(res, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost).' }, 400);
  }
  const clientId = randomToken('cc_client_', 18);
  const name = String(body.client_name || 'MCP client').slice(0, 100);
  await repo.putJson(`auth/clients/${clientId}.json`, { client_id: clientId, name, redirect_uris: uris, created_at: new Date().toISOString() }, null);
  json(res, {
    client_id: clientId, client_name: name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], token_endpoint_auth_method: 'none', client_id_issued_at: Math.floor(Date.now() / 1000),
  }, 201);
}

async function loadClient(clientId, redirectUri) {
  const id = String(clientId || '');
  if (!/^cc_client_[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, 'Unknown client. Remove and re-add the connector in Claude.');
  const r = await repo.getJson(`auth/clients/${id}.json`);
  if (!r) throw new HttpError(400, 'Unknown client. Remove and re-add the connector in Claude.');
  if (!r.value.redirect_uris.includes(String(redirectUri || ''))) throw new HttpError(400, 'Redirect URI does not match this client.');
  return r.value;
}

function consentPage({ user, client, params, csrf }) {
  const hidden = Object.entries(params).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const host = (() => { try { return new URL(params.redirect_uri).host; } catch { return ''; } })();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${escapeHtml(user.agent_name)}</title><link rel="stylesheet" href="/app.css"></head>
<body class="auth-page"><main class="auth-card">
<div class="brand-mark">LMT</div>
<h1>Connect ${escapeHtml(client.name || 'Claude')} to ${escapeHtml(user.agent_name)}</h1>
<p class="muted">Signed in as <strong>${escapeHtml(user.name)}</strong> (${escapeHtml(user.username)}).</p>
<p><strong>${escapeHtml(client.name || 'This app')}</strong> at <code>${escapeHtml(host)}</code> will be able to:</p>
<ul class="perm-list">
<li>Search and read everything on your dashboard (messages, calendar, contacts, files, personal and business items)</li>
<li>Save your morning brief, flag emails and add to-dos</li>
<li>Draft replies and propose actions. <em>Nothing is sent, accepted, declined or deleted without your OK on the dashboard.</em></li>
</ul>
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<div class="row gap"><button class="btn primary" name="decision" value="allow">Allow</button>
<button class="btn ghost" name="decision" value="deny">Cancel</button></div></form>
</main></body></html>`;
}

export async function authorize(req, res) {
  const url = new URL(req.url, 'http://x');
  const isPost = req.method === 'POST';
  const p = isPost ? await readForm(req) : Object.fromEntries(url.searchParams);
  const params = {
    response_type: p.response_type, client_id: p.client_id, redirect_uri: p.redirect_uri, state: p.state || '',
    code_challenge: p.code_challenge, code_challenge_method: p.code_challenge_method, scope: p.scope || 'mcp', resource: p.resource || '',
  };
  const client = await loadClient(params.client_id, params.redirect_uri);
  const back = (q2) => {
    const u = new URL(params.redirect_uri);
    for (const [k, v] of Object.entries(q2)) u.searchParams.set(k, v);
    if (params.state) u.searchParams.set('state', params.state);
    return redirect(res, u.toString());
  };
  if (params.response_type !== 'code') return back({ error: 'unsupported_response_type' });
  if (params.code_challenge_method !== 'S256' || !params.code_challenge) return back({ error: 'invalid_request', error_description: 'PKCE S256 required' });

  const session = await sessionFromReq(req);
  if (!session) return redirect(res, `/login?next=${encodeURIComponent(`/oauth/authorize?${new URLSearchParams(params).toString()}`)}`);
  if (!isPost) return html(res, consentPage({ user: session.user, client, params, csrf: session.csrf }));
  if (!safeEqual(p.csrf || '', session.csrf)) throw new HttpError(403, 'Security check failed. Start the connection again from Claude.');
  if (p.decision !== 'allow') return back({ error: 'access_denied' });

  const code = randomToken('', 32);
  await repo.putJson(`auth/codes/${sha256(code)}.json`, {
    client_id: client.client_id, user: session.user.username, redirect_uri: params.redirect_uri, code_challenge: params.code_challenge,
    keys: sealKeysFor(session.keys, code), expires_at: new Date(Date.now() + 10 * 60e3).toISOString(),
  }, null);
  return back({ code });
}

async function issuePair(acct, clientId) {
  const access = await issueToken(acct, { kind: 'oauth', clientId, ttlSeconds: ACCESS_TTL });
  const refresh = randomToken('cc_rt_', 32);
  await repo.putJson(`auth/refresh/${sha256(refresh)}.json`, {
    user: acct.user.username, client_id: clientId, access_hash: sha256(access.token), keys: sealKeysFor(acct.keys, refresh),
    expires_at: new Date(Date.now() + REFRESH_TTL * 1000).toISOString(),
  }, null);
  return { access_token: access.token, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'mcp' };
}

// Read a one-time record and delete it at once, so it can't be used twice.
async function takeOnce(path) {
  const r = await repo.get(path);
  if (!r) return null;
  try { await repo.del(path, r.sha); } catch { return null; }
  return JSON.parse(r.buf.toString('utf8'));
}

export async function token(req, res) {
  rateLimit(`oauth-token:${clientIp(req)}`, 60, 60);
  const p = await readForm(req);
  const fail = (error, description, status = 400) => json(res, { error, error_description: description }, status);
  if (p.grant_type === 'authorization_code') {
    const code = String(p.code || '');
    const row = code ? await takeOnce(`auth/codes/${sha256(code)}.json`) : null;
    if (!row || new Date(row.expires_at) < new Date()) return fail('invalid_grant', 'Code is invalid, expired or already used.');
    if (row.client_id !== p.client_id || row.redirect_uri !== p.redirect_uri) return fail('invalid_grant', 'Client or redirect URI mismatch.');
    const challenge = crypto.createHash('sha256').update(String(p.code_verifier || '')).digest('base64url');
    if (!safeEqual(challenge, row.code_challenge)) return fail('invalid_grant', 'PKCE verification failed.');
    const user = await getProfile(row.user);
    if (!user || user.disabled_at) return fail('invalid_grant', 'Account unavailable.');
    const client = await repo.getJson(`auth/clients/${row.client_id}.json`);
    await recordOAuthConnection(user.username, row.client_id, client ? client.value.name : 'Claude app');
    return json(res, await issuePair({ user: await getProfile(row.user), keys: openKeysFor(row.keys, code) }, row.client_id));
  }
  if (p.grant_type === 'refresh_token') {
    const rt = String(p.refresh_token || '');
    const row = rt.startsWith('cc_rt_') ? await takeOnce(`auth/refresh/${sha256(rt)}.json`) : null;
    if (!row || new Date(row.expires_at) < new Date()) return fail('invalid_grant', 'Refresh token is invalid or expired.');
    if (p.client_id && p.client_id !== row.client_id) return fail('invalid_grant', 'Client mismatch.');
    await repo.remove(`auth/tokens/${row.access_hash}.json`).catch(() => {});
    const user = await getProfile(row.user);
    if (!user || user.disabled_at || !hasConnection(user, { kind: 'oauth', client_id: row.client_id })) return fail('invalid_grant', 'This connection was removed. Reconnect from Claude.');
    return json(res, await issuePair({ user, keys: openKeysFor(row.keys, rt) }, row.client_id));
  }
  return fail('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

export async function revoke(req, res) {
  const p = await readForm(req);
  const h = sha256(String(p.token || ''));
  await repo.remove(`auth/tokens/${h}.json`).catch(() => {});
  await repo.remove(`auth/refresh/${h}.json`).catch(() => {});
  json(res, {});
}
