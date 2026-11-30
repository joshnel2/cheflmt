// Minimal OAuth 2.1 authorization server for the MCP endpoint, so Claude (web, desktop, phone)
// can connect as a custom connector: dynamic client registration, PKCE (S256), refresh tokens.
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { HttpError, json, html, redirect, readForm, baseUrl, escapeHtml } from './http.js';
import { sessionFromReq, log, rateLimit } from './auth.js';
import { randomToken, sha256, safeEqual } from './crypto.js';
import { clientIp } from './http.js';

const ACCESS_TTL = 3600;          // 1 hour
const REFRESH_TTL = 60 * 86400;   // 60 days

export function protectedResource(req, res) {
  const base = baseUrl(req);
  json(res, {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp'],
    resource_name: 'Communication Central',
  });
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
  await rateLimit(`oauth-register:${clientIp(req)}`, 20, 3600);
  const body = await readForm(req);
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
    return json(res, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost).' }, 400);
  }
  const clientId = randomToken('cc_client_', 18);
  const name = String(body.client_name || 'MCP client').slice(0, 100);
  await q('INSERT INTO oauth_clients (client_id, name, redirect_uris) VALUES ($1,$2,$3)', [clientId, name, uris]);
  json(res, {
    client_id: clientId,
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    client_id_issued_at: Math.floor(Date.now() / 1000),
  }, 201);
}

async function loadClient(clientId, redirectUri) {
  const c = await one('SELECT client_id, name, redirect_uris FROM oauth_clients WHERE client_id = $1', [String(clientId || '')]);
  if (!c) throw new HttpError(400, 'Unknown client. Remove and re-add the connector in Claude.');
  if (!c.redirect_uris.includes(String(redirectUri || ''))) throw new HttpError(400, 'Redirect URI does not match this client.');
  return c;
}

function consentPage({ user, client, params, csrf }) {
  const hidden = Object.entries(params).map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join('');
  const host = (() => { try { return new URL(params.redirect_uri).host; } catch { return ''; } })();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${escapeHtml(user.agent_name)}</title><link rel="stylesheet" href="/app.css"></head>
<body class="auth-page"><main class="auth-card">
<div class="brand-mark">CC</div>
<h1>Connect ${escapeHtml(client.name || 'Claude')} to ${escapeHtml(user.agent_name)}</h1>
<p class="muted">Signed in as <strong>${escapeHtml(user.name)}</strong> (${escapeHtml(user.email)}).</p>
<p><strong>${escapeHtml(client.name || 'This app')}</strong> at <code>${escapeHtml(host)}</code> will be able to:</p>
<ul class="perm-list">
<li>Search and read your Communication Central data (email, calendar, files, notes)</li>
<li>Read your morning brief and add to-dos</li>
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
  if (!session) {
    const next = `/oauth/authorize?${new URLSearchParams(params).toString()}`;
    return redirect(res, `/login?next=${encodeURIComponent(next)}`);
  }
  if (!isPost) return html(res, consentPage({ user: session.user, client, params, csrf: session.csrf }));
  if (!safeEqual(p.csrf || '', session.csrf)) throw new HttpError(403, 'Security check failed. Start the connection again from Claude.');
  if (p.decision !== 'allow') return back({ error: 'access_denied' });

  const code = randomToken('', 32);
  await q(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')`,
    [sha256(code), client.client_id, session.user.id, params.redirect_uri, params.code_challenge, params.scope],
  );
  await log(session.user.id, 'user', session.user.id, 'mcp_connect_approved', { client: client.name });
  return back({ code });
}

async function issueTokens(userId, clientId) {
  const access = randomToken('cc_at_', 32);
  const refresh = randomToken('cc_rt_', 32);
  await q(
    `INSERT INTO api_tokens (user_id, kind, client_id, prefix, token_hash, refresh_hash, expires_at, refresh_expires_at)
     VALUES ($1,'oauth',$2,$3,$4,$5, now() + make_interval(secs => $6), now() + make_interval(secs => $7))`,
    [userId, clientId, access.slice(0, 12), sha256(access), sha256(refresh), ACCESS_TTL, REFRESH_TTL],
  );
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'mcp' };
}

export async function token(req, res) {
  await rateLimit(`oauth-token:${clientIp(req)}`, 60, 60);
  const p = await readForm(req);
  const fail = (error, description, status = 400) => json(res, { error, error_description: description }, status);
  if (p.grant_type === 'authorization_code') {
    const row = await one(
      `UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING *`,
      [sha256(String(p.code || ''))],
    );
    if (!row) return fail('invalid_grant', 'Code is invalid, expired or already used.');
    if (row.client_id !== p.client_id || row.redirect_uri !== p.redirect_uri) return fail('invalid_grant', 'Client or redirect URI mismatch.');
    const challenge = crypto.createHash('sha256').update(String(p.code_verifier || '')).digest('base64url');
    if (!safeEqual(challenge, row.code_challenge)) return fail('invalid_grant', 'PKCE verification failed.');
    return json(res, await issueTokens(row.user_id, row.client_id));
  }
  if (p.grant_type === 'refresh_token') {
    const row = await one(
      `UPDATE api_tokens SET revoked_at = now()
        WHERE refresh_hash = $1 AND kind = 'oauth' AND revoked_at IS NULL AND refresh_expires_at > now()
        RETURNING user_id, client_id`,
      [sha256(String(p.refresh_token || ''))],
    );
    if (!row) return fail('invalid_grant', 'Refresh token is invalid or expired.');
    if (p.client_id && p.client_id !== row.client_id) return fail('invalid_grant', 'Client mismatch.');
    return json(res, await issueTokens(row.user_id, row.client_id));
  }
  return fail('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

export async function revoke(req, res) {
  const p = await readForm(req);
  const h = sha256(String(p.token || ''));
  await q('UPDATE api_tokens SET revoked_at = now() WHERE (token_hash = $1 OR refresh_hash = $1) AND revoked_at IS NULL', [h]);
  json(res, {});
}
