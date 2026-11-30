// End-to-end tests against the real router with in-memory storage (same layout as the GitHub repo).
// Claude is played by the test, calling the MCP tools the way a scheduled Claude routine would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

process.env.DATA_DIR = 'memory';
delete process.env.GITHUB_TOKEN;
delete process.env.VERCEL;
delete process.env.APP_URL;

let server, BASE, accounts, repo;

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async req(method, p, { body, raw, headers = {}, bearer, form } = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    let payload;
    if (raw) payload = raw;
    else if (form) { payload = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
    else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    const r = await fetch(BASE + p, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of r.headers.getSetCookie ? r.headers.getSetCookie() : []) if (c.startsWith('cc_session=')) this.cookie = c.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    return { status: r.status, data, headers: r.headers };
  }
  async login(username, password) {
    const r = await this.req('POST', '/api/auth/login', { body: { email: username, password } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    this.csrf = r.data.csrf;
  }
}

const PW = 'correct horse battery staple';
const S = new Client();
const T = new Client();
const A = new Client();
let agentKey, emailId, fileId, token;

async function mcp(tok, method, params = {}) {
  return new Client().req('POST', '/mcp', { bearer: tok, body: { jsonrpc: '2.0', id: 1, method, params } });
}
async function call(tok, name, args) {
  const r = await mcp(tok, 'tools/call', { name, arguments: args });
  assert.equal(r.data.result.isError, false, `${name}: ${r.data.result.content[0].text}`);
  return JSON.parse(r.data.result.content[0].text);
}

before(async () => {
  const { handle } = await import('../src/router.js');
  accounts = await import('../src/accounts.js');
  repo = await import('../src/repo.js');
  server = http.createServer(handle);
  await new Promise((r) => server.listen(0, r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  await accounts.bootstrap();
  await accounts.createUser({ username: 'admin1', name: 'Josh Admin', password: PW, role: 'admin' });
  await accounts.createUser({ username: 'stevent', name: 'Steven Test', password: PW });
  await accounts.createUser({ username: 'taylor', name: 'Taylor Test', password: PW, agentName: 'Ava' });
});

after(() => server.close());

test('first start creates josh and steven with no keys until they sign in; nothing stored in the clear', async () => {
  const s = await accounts.getProfile('steven');
  assert.equal(s.keyring, null);
  assert.ok(s.password_hash.startsWith('pbkdf2-sha256$'));
  assert.equal((await accounts.getProfile('josh')).role, 'admin');
  assert.equal((await new Client().req('GET', '/api/health')).data.ok, true);
});

test('sign in, CSRF, wrong password', async () => {
  assert.equal((await new Client().req('POST', '/api/auth/login', { body: { email: 'stevent', password: 'nope-nope-nope' } })).status, 401);
  await S.login('stevent', PW);
  await T.login('taylor', PW);
  await A.login('admin1', PW);
  assert.equal((await S.req('GET', '/api/me')).data.user.name, 'Steven Test');
  const saved = S.csrf;
  S.csrf = 'wrong';
  assert.equal((await S.req('POST', '/api/todos', { body: { title: 'x' } })).status, 403);
  S.csrf = saved;
});

test('sources and an agent key; agents push data that only the owner can read', async () => {
  for (const [slug, scope] of [['outlook-work', 'work'], ['imessage', 'personal'], ['apple-contacts', 'work']]) {
    assert.equal((await S.req('POST', '/api/connectors', { body: { slug, label: slug, scope } })).status, 201);
  }
  const k = await S.req('POST', '/api/agent-keys', { body: { name: 'Test agent', connector_ids: ['outlook-work', 'imessage', 'apple-contacts'] } });
  assert.equal(k.status, 201, JSON.stringify(k.data));
  agentKey = k.data.key;
  const ag = new Client();
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const p = await ag.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'outlook-work', items: [
    { kind: 'email', external_id: 'e1', title: 'Promo calendar sign-off', author: 'Dana Ruiz', occurred_at: at(-2), body: 'Please sign off by Thursday.', data: { direction: 'in', unread: true, thread_id: 't1' } },
    { kind: 'event', external_id: 'c1', title: 'Valley ops', starts_at: at(3), ends_at: at(4) },
    { kind: 'event', external_id: 'c2', title: "Nathan's call", starts_at: at(3.5), ends_at: at(4.5) },
  ] } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  await ag.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'imessage', items: [{ kind: 'message', external_id: 's1', title: 'Text', author: 'Emma', occurred_at: at(-1), body: 'Concert at 6!', data: { channel: 'iMessage', unread: true } }] } });
  await ag.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'apple-contacts', items: [{ kind: 'contact', external_id: 'k1', title: 'Dana Ruiz', data: { email: 'dana@example.com' } }] } });
  // the inbox in the repo is ciphertext
  const inbox = await repo.list('users/stevent/inbox');
  assert.ok(inbox.length >= 3);
  const raw = await repo.get(`users/stevent/inbox/${inbox[0]}`);
  assert.ok(!raw.buf.toString('latin1').includes('Promo calendar'), 'agent notes are encrypted');
  // re-sending the same external_id updates instead of duplicating
  await ag.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'outlook-work', items: [{ kind: 'event', external_id: 'c1', title: 'Valley ops (moved)', starts_at: at(3), ends_at: at(4) }] } });

  const msgs = (await S.req('GET', '/api/windows/messages')).data.messages;
  assert.ok(msgs.some((m) => m.kind === 'message' && m.scope === 'personal'));
  emailId = msgs.find((m) => m.title === 'Promo calendar sign-off').id;
  const events = (await S.req('GET', '/api/windows/calendar')).data.events;
  assert.equal(events.length, 2);
  assert.ok(events.some((e) => e.title === 'Valley ops (moved)'));
  assert.ok(events.every((e) => e.conflicts_with.length === 1));
  assert.equal((await S.req('GET', '/api/windows/contacts?q=dana')).data.contacts.length, 1);
  assert.equal((await repo.list('users/stevent/inbox')).length, 0, 'inbox emptied after merge');
  const stored = await repo.get('users/stevent/data.enc');
  assert.ok(!stored.buf.toString('latin1').includes('Promo'), 'data file is encrypted');
});

test('upload is searchable; file opens; password change keeps it readable', async () => {
  const r = await S.req('POST', '/api/files', { raw: Buffer.from('Phyllo dough 12oz: $3.10 per case'), headers: { 'X-Filename': 'price-list.txt' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  fileId = r.data.id;
  assert.ok((await S.req('GET', '/api/search?q=phyllo')).data.results.some((x) => x.type === 'file'));
  assert.match((await S.req('GET', `/api/files/${fileId}/download`)).data, /Phyllo/);
  assert.equal((await S.req('POST', '/api/password', { body: { current: PW, next: 'a brand new long password' } })).status, 200);
  const S2 = new Client();
  await S2.login('stevent', 'a brand new long password');
  assert.match((await S2.req('GET', `/api/files/${fileId}/download`)).data, /Phyllo/);
  assert.equal((await S2.req('POST', '/api/password', { body: { current: 'a brand new long password', next: PW } })).status, 200);
});

test('Claude over MCP reads everything and writes back the brief, flags and to-dos', async () => {
  assert.equal((await new Client().req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize' } })).status, 401);
  token = (await S.req('POST', '/api/mcp-tokens', { body: { name: 'routine' } })).data.token;
  assert.equal((await S.req('GET', '/api/me')).data.claude_connected, true);
  assert.ok((await call(token, 'list_messages', { scope: 'personal' })).some((m) => m.title === 'Text'));
  assert.equal((await call(token, 'list_calendar', {})).length, 2);
  const queue = await call(token, 'list_untriaged_email', {});
  assert.equal(queue.length, 1);
  await call(token, 'flag_email', { item_id: queue[0].id, summary: 'Needs sign-off', draft_reply: 'Approved.', score: 88 });
  await call(token, 'add_todo', { title: 'Sign off on promo', item_id: queue[0].id });
  await call(token, 'save_brief', { spoken: 'Two meetings overlap.', markdown: '## Today\n- Overlap at 10' });
  assert.match((await S.req('GET', '/api/windows/brief')).data.brief.content, /Overlap/);
  assert.equal((await S.req('GET', '/api/windows/priority')).data.items[0].draft_reply, 'Approved.');
  await call(token, 'draft_reply', { item_id: emailId, body: 'Approved, thanks!' });
  const pending = (await S.req('GET', '/api/approvals')).data.approvals.find((a) => a.action_type === 'reply_email');
  assert.equal(pending.status, 'pending');
  assert.equal((await new Client().req('GET', '/api/agent/actions', { bearer: agentKey })).data.actions.length, 0);
  await S.req('POST', `/api/approvals/${pending.id}`, { body: { decision: 'approve' } });
  const actions = (await new Client().req('GET', '/api/agent/actions', { bearer: agentKey })).data.actions;
  assert.equal(actions.length, 1);
  assert.equal(actions[0].item_external_id, 'e1');
  assert.equal((await new Client().req('POST', `/api/agent/actions/${pending.id}/result`, { bearer: agentKey, body: { ok: true } })).data.status, 'done');
});

test('second user sees none of Steven\'s data', async () => {
  for (const w of ['messages', 'contacts', 'priority', 'calendar', 'todos', 'approvals', 'files', 'brief', 'family']) {
    const s = JSON.stringify((await T.req('GET', `/api/windows/${w}`)).data);
    for (const secret of ['Promo', 'Valley ops', 'Concert', 'Dana', 'price-list', 'Overlap']) assert.ok(!s.includes(secret), `${w} leaked ${secret}`);
  }
  assert.equal((await T.req('GET', '/api/search?q=promo')).data.results.length, 0);
  assert.equal((await T.req('GET', `/api/items/${emailId}`)).status, 404);
  assert.equal((await T.req('GET', `/api/files/${fileId}/download`)).status, 404);
  const tt = (await T.req('POST', '/api/mcp-tokens', { body: { name: 't' } })).data.token;
  assert.equal((await call(tt, 'search', { query: 'promo' })).length, 0);
  assert.equal((await mcp(tt, 'tools/call', { name: 'get_item', arguments: { id: emailId } })).data.result.isError, true);
  assert.equal((await new Client().req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'nope', items: [{ kind: 'note', external_id: 'x' }] } })).status, 404);
});

test('admin sees people and health only; can add a person', async () => {
  assert.equal((await S.req('GET', '/api/admin/overview')).status, 403);
  const o = await A.req('GET', '/api/admin/overview');
  assert.equal(o.status, 200);
  assert.ok(!JSON.stringify(o.data).includes('Promo'));
  assert.equal((await A.req('POST', '/api/admin/users', { body: { name: 'Jonathan', username: 'jonathan', password: 'a-long-temporary-pass', agent_name: 'Max' } })).status, 201);
  const J = new Client();
  await J.login('jonathan', 'a-long-temporary-pass');
  assert.equal((await J.req('GET', '/api/me')).data.user.agent_name, 'Max');
});

test('MCP OAuth: consent, PKCE exchange, refresh', async () => {
  const reg = await new Client().req('POST', '/oauth/register', { body: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } });
  assert.equal(reg.status, 201);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const params = { response_type: 'code', client_id: reg.data.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'xyz', scope: 'mcp' };
  const consent = await S.req('GET', `/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(consent.status, 200);
  const csrf = consent.data.match(/name="csrf" value="([^"]+)"/)[1];
  const loc = new URL((await S.req('POST', '/oauth/authorize', { form: { ...params, csrf, decision: 'allow' } })).headers.get('location'));
  const tok = await new Client().req('POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: loc.searchParams.get('code'), client_id: reg.data.client_id, redirect_uri: params.redirect_uri, code_verifier: verifier } });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  assert.ok((await call(tok.data.access_token, 'list_messages', {})).length > 0);
  const ref = await new Client().req('POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: tok.data.refresh_token, client_id: reg.data.client_id } });
  assert.equal(ref.status, 200);
  assert.equal((await mcp(tok.data.access_token, 'tools/list')).status, 401, 'old access token is retired');
});
