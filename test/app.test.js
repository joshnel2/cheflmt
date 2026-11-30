// End-to-end tests against the real router and an in-memory Postgres (PGlite).
// Claude is played by the test, calling the MCP tools the way a scheduled Claude routine would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
process.chdir(tmp); // local blob store lives under ./.data
process.env.DATABASE_URL = 'pglite:memory';
process.env.CRON_SECRET = 'test-cron-secret';
delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.APP_URL;

let server;
let BASE;
let mod;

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
  async login(email, password) {
    const r = await this.req('POST', '/api/auth/login', { body: { email, password } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    this.csrf = r.data.csrf;
  }
}

const PW = 'correct horse battery staple';
let steven, taylor, org;

before(async () => {
  const { handle } = await import('../src/router.js');
  mod = { users: await import('../src/users.js'), db: await import('../src/db.js'), crypto: await import('../src/crypto.js') };
  server = http.createServer(handle);
  await new Promise((r) => server.listen(0, r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  org = await mod.users.ensureOrg();
  await mod.users.onboardUser({ orgId: org.id, email: 'admin@test.local', name: 'Josh Admin', password: PW, role: 'admin' });
  steven = await mod.users.onboardUser({ orgId: org.id, email: 'steven@test.local', name: 'Steven Marlowe', password: PW, keyAccounts: ["Nathan's", 'Smithfield'] });
  taylor = await mod.users.onboardUser({ orgId: org.id, email: 'taylor@test.local', name: 'Taylor Test', password: PW, agentName: 'Ava' });
  for (const s of ['outlook-work', 'apple-contacts', 'gmail', 'imessage']) await mod.users.addConnector(steven.id, { slug: s, label: s, scope: s === 'gmail' || s === 'imessage' ? 'personal' : 'work' });
  await mod.users.addConnector(taylor.id, { slug: 'outlook-work', label: 'Outlook', scope: 'work' });
});

after(async () => {
  server.close();
  await mod.db.closeDb();
});

const S = new Client();
const T = new Client();
const A = new Client();
let agentKey, stevenFileId, stevenEmailId, stevenToken;

async function mcp(token, method, params = {}, id = 1) {
  return new Client().req('POST', '/mcp', { bearer: token, body: { jsonrpc: '2.0', id, method, params } });
}
async function call(token, name, args) {
  const r = await mcp(token, 'tools/call', { name, arguments: args });
  assert.equal(r.data.result.isError, false, `${name}: ${r.data.result.content[0].text}`);
  return JSON.parse(r.data.result.content[0].text);
}

test('first start creates the catalog and the first accounts from built-in hashes', async () => {
  await new Client().req('GET', '/api/health');
  const n = await mod.db.q('SELECT count(*)::int AS n FROM catalog_systems WHERE org_id = $1', [org.id]);
  assert.equal(n[0].n, 75);
  const first = await mod.db.q(`SELECT email, role, public_key IS NULL AS no_keys FROM users WHERE email IN ('josh','steven') ORDER BY email`);
  assert.deepEqual(first.map((u) => [u.email, u.role, u.no_keys]), [['josh', 'admin', true], ['steven', 'user', true]]);
  // a pbkdf2 hash (the format the first accounts use) verifies and is upgraded on sign-in
  const salt = crypto.randomBytes(16);
  const h = `pbkdf2-sha256$1000$${salt.toString('base64')}$${crypto.pbkdf2Sync('pw-123456789012', salt, 1000, 32, 'sha256').toString('base64')}`;
  assert.equal(mod.crypto.verifyPassword('pw-123456789012', h), true);
  assert.equal(mod.crypto.verifyPassword('wrong', h), false);
  await mod.users.onboardUser({ orgId: org.id, email: 'hashuser', name: 'Hash User', passwordHash: h });
  await new Client().login('hashuser', 'pw-123456789012');
  const u = await mod.db.q(`SELECT password_hash, public_key IS NOT NULL AS has_keys FROM users WHERE email = 'hashuser'`);
  assert.match(u[0].password_hash, /^scrypt\$/);
  assert.equal(u[0].has_keys, true, 'keys are made from the password at first sign-in');
});

test('login: wrong password fails, right password works, CSRF is required', async () => {
  assert.equal((await new Client().req('POST', '/api/auth/login', { body: { email: 'steven@test.local', password: 'nope-nope-nope' } })).status, 401);
  await S.login('steven@test.local', PW);
  await T.login('taylor@test.local', PW);
  await A.login('admin@test.local', PW);
  assert.equal((await S.req('GET', '/api/me')).data.user.name, 'Steven Marlowe');
  assert.equal((await new Client().req('GET', '/api/me')).status, 401);
  const saved = S.csrf;
  S.csrf = 'wrong';
  assert.equal((await S.req('POST', '/api/todos', { body: { title: 'x' } })).status, 403);
  S.csrf = saved;
});

test("upload is searchable, locked with Steven's key, and opens only with his session", async () => {
  const r = await S.req('POST', '/api/files', {
    raw: Buffer.from('Fillo Factory price list 2027\nPhyllo dough 12oz: $3.10 per case'),
    headers: { 'X-Filename': 'fillo-price-list.txt', 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  stevenFileId = r.data.id;
  const s = await S.req('GET', '/api/search?q=phyllo%20dough');
  assert.ok(s.data.results.some((x) => x.type === 'file' && x.title === 'fillo-price-list.txt'));
  const blobDir = path.join(tmp, '.data', 'blobs');
  const stored = fs.readdirSync(blobDir, { recursive: true }).filter((f) => String(f).endsWith('.bin'));
  const bytes = fs.readFileSync(path.join(blobDir, String(stored[0])));
  assert.ok(!bytes.toString('latin1').includes('Phyllo'), 'stored bytes are encrypted');
  assert.match((await S.req('GET', `/api/files/${stevenFileId}/download`)).data, /Phyllo dough/);
  // the stored private key only opens with Steven's password
  const row = (await mod.db.q('SELECT private_key_enc, key_salt FROM users WHERE id = $1', [steven.id]))[0];
  assert.throws(() => mod.crypto.unlockPrivateKey(row, 'not his password'));
  assert.match(mod.crypto.unlockPrivateKey(row, PW), /PRIVATE KEY/);
});

test('password change keeps files readable', async () => {
  const NEW = 'a brand new long password';
  assert.equal((await S.req('POST', '/api/password', { body: { current: PW, next: NEW } })).status, 200);
  const S2 = new Client();
  await S2.login('steven@test.local', NEW);
  assert.match((await S2.req('GET', `/api/files/${stevenFileId}/download`)).data, /Phyllo dough/);
  assert.equal((await S2.req('POST', '/api/password', { body: { current: NEW, next: PW } })).status, 200);
});

test('bad file types are rejected', async () => {
  assert.equal((await S.req('POST', '/api/files', { raw: Buffer.from('MZ\x90\x00binary'), headers: { 'X-Filename': 'evil.exe' } })).status, 415);
  assert.equal((await S.req('POST', '/api/files', { raw: Buffer.from('not really a pdf'), headers: { 'X-Filename': 'x.pdf' } })).status, 415);
});

test('agents push email, texts, events and contacts; they land in Messages, Calendar and Contacts', async () => {
  const conns = await S.req('GET', '/api/connectors');
  const k = await S.req('POST', '/api/agent-keys', { body: { name: 'Test agent', connector_ids: conns.data.connectors.map((c) => Number(c.id)) } });
  assert.equal(k.status, 201, JSON.stringify(k.data));
  agentKey = k.data.key;
  const agent = new Client();
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const push = await agent.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'outlook-work', items: [
    { kind: 'email', external_id: 'e1', title: 'Promo calendar sign-off', author: 'Dana Ruiz', occurred_at: at(-2), body: 'Please sign off on the Smithfield promo by Thursday.', data: { direction: 'in', unread: true, thread_id: 't1', from_email: 'dana@example.com' } },
    { kind: 'email', external_id: 'e2', title: 'Monogram proposal', occurred_at: at(-80), body: 'Proposal attached', data: { direction: 'out', thread_id: 't2', to: ['buyer@example.com'] } },
    { kind: 'event', external_id: 'c1', title: 'Valley ops', starts_at: at(3), ends_at: at(4) },
    { kind: 'event', external_id: 'c2', title: "Nathan's call", starts_at: at(3.5), ends_at: at(4.5) },
    { kind: 'metric', external_id: 'm1', title: 'Revenue', occurred_at: at(-1), data: { name: 'Valley revenue', value: '1,200' } },
  ] } });
  assert.equal(push.status, 200, JSON.stringify(push.data));
  assert.equal(push.data.inserted, 5);
  const again = await agent.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'outlook-work', items: [{ kind: 'event', external_id: 'c1', title: 'Valley ops (moved)', starts_at: at(3), ends_at: at(4) }] } });
  assert.equal(again.data.updated, 1, 'de-duplicated by external_id');
  await agent.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'imessage', items: [
    { kind: 'message', external_id: 'sms1', title: 'Text', author: 'Emma', occurred_at: at(-1), body: 'Concert starts at 6!', data: { channel: 'iMessage', unread: true } },
  ] } });
  const contacts = await agent.req('POST', '/api/agent/items', { bearer: agentKey, body: { connector: 'apple-contacts', items: [
    { kind: 'contact', external_id: 'k1', title: 'Dana Ruiz', data: { email: 'dana@example.com' } },
    { kind: 'contact', external_id: 'k2', title: 'Dana Ruiz', data: { email: 'DANA@example.com' } },
  ] } });
  assert.equal(contacts.data.inserted, 2);
  // an agent can also store a file for Steven while he's away
  const f = await agent.req('POST', '/api/agent/files', { bearer: agentKey, raw: Buffer.from('agent notes'), headers: { 'X-Filename': 'notes.txt', 'X-Connector': 'outlook-work' } });
  assert.equal(f.status, 201, JSON.stringify(f.data));

  const msgs = (await S.req('GET', '/api/windows/messages')).data.messages;
  assert.ok(msgs.some((m) => m.kind === 'message' && m.scope === 'personal' && m.channel === 'iMessage'));
  assert.ok(msgs.some((m) => m.kind === 'email' && m.title === 'Promo calendar sign-off'));
  const personalOnly = (await S.req('GET', '/api/windows/messages?scope=personal')).data.messages;
  assert.ok(personalOnly.every((m) => m.scope === 'personal'));
  const events = (await S.req('GET', '/api/windows/calendar')).data.events;
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.conflicts_with.length === 1), 'overlapping events are flagged');
  assert.equal((await S.req('GET', '/api/windows/contacts?q=dana')).data.contacts.length, 2);
  assert.equal((await S.req('GET', '/api/windows/metrics')).status, 200, 'a bad metric value does not break the window');
  const pri = await S.req('GET', '/api/windows/priority');
  stevenEmailId = pri.data.items.find((i) => i.title === 'Promo calendar sign-off').id;
  assert.ok((await S.req('GET', '/api/windows/waiting')).data.emails.some((e) => e.title === 'Monogram proposal'));
  assert.equal((await S.req('GET', '/api/glance')).data.next_meeting.title, 'Valley ops (moved)');
});

test('agent keys are scoped: wrong key, other people\'s connectors, revoked key', async () => {
  const agent = new Client();
  assert.equal((await agent.req('POST', '/api/agent/items', { bearer: 'cc_ak_nope', body: { connector: 'outlook-work', items: [] } })).status, 401);
  const tConns = await T.req('GET', '/api/connectors');
  const tk = await T.req('POST', '/api/agent-keys', { body: { name: 'Taylor agent', connector_ids: tConns.data.connectors.map((c) => Number(c.id)) } });
  const sConns = await S.req('GET', '/api/connectors');
  assert.equal((await T.req('POST', '/api/agent-keys', { body: { name: 'x', connector_ids: [Number(sConns.data.connectors[0].id)] } })).status, 400);
  const p = await agent.req('POST', '/api/agent/items', { bearer: tk.data.key, body: { connector: 'outlook-work', items: [{ kind: 'email', external_id: 'tx', title: 'Taylor only', body: 'hello', data: { direction: 'in' } }] } });
  assert.equal(p.status, 200);
  assert.equal((await S.req('GET', '/api/search?q=Taylor')).data.results.length, 0);
  const keys = (await T.req('GET', '/api/connectors')).data.keys;
  await T.req('DELETE', `/api/agent-keys/${keys[0].id}`);
  assert.equal((await agent.req('POST', '/api/agent/items', { bearer: tk.data.key, body: { connector: 'outlook-work', items: [{ kind: 'note', external_id: 'n', title: 'x' }] } })).status, 401);
});

test('Claude over MCP reads everything and writes the brief, triage and to-dos back', async () => {
  const noAuth = await new Client().req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate'), /resource_metadata=/);
  stevenToken = (await S.req('POST', '/api/mcp-tokens', { body: { name: 'routine' } })).data.token;
  assert.equal((await S.req('GET', '/api/me')).data.claude_connected, true);
  const init = await mcp(stevenToken, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  assert.match(init.data.result.instructions, /Approve before acting/);
  const names = (await mcp(stevenToken, 'tools/list')).data.result.tools.map((x) => x.name);
  for (const n of ['search', 'list_messages', 'list_calendar', 'list_contacts', 'personal_and_family', 'business_metrics', 'save_brief', 'flag_email', 'add_todo', 'draft_reply']) assert.ok(names.includes(n), n);
  assert.ok((await call(stevenToken, 'list_messages', { scope: 'personal' })).some((m) => m.title === 'Text'));
  assert.equal((await call(stevenToken, 'list_calendar', {})).length, 2);
  assert.equal((await call(stevenToken, 'list_contacts', { query: 'dana' })).length, 2);
  assert.match(JSON.stringify(await call(stevenToken, 'search', { query: 'phyllo' })), /fillo-price-list/);
  // the morning routine
  const queue = await call(stevenToken, 'list_untriaged_email', {});
  assert.deepEqual(queue.map((e) => e.title), ['Promo calendar sign-off']);
  await call(stevenToken, 'flag_email', { item_id: Number(queue[0].id), summary: 'Needs your sign-off by Thursday', reason: 'Direct ask', draft_reply: 'Thanks Dana, approved.', score: 88 });
  await call(stevenToken, 'add_todo', { title: 'Sign off on Q1 promo calendar', item_id: Number(queue[0].id) });
  assert.equal((await call(stevenToken, 'list_untriaged_email', {})).length, 0);
  await call(stevenToken, 'save_brief', { spoken: 'One priority email; two meetings overlap at ten.', markdown: `## Today\n- **Sign off** on the promo #${queue[0].id}`, based_on_ids: [Number(queue[0].id)] });
  const brief = (await S.req('GET', '/api/windows/brief')).data.brief;
  assert.match(brief.content, /Sign off/);
  assert.deepEqual(brief.based_on.items, [Number(queue[0].id)]);
  assert.match((await mcp(stevenToken, 'tools/call', { name: 'get_brief', arguments: {} })).data.result.content[0].text, /overlap/);
  const pri = (await S.req('GET', '/api/windows/priority')).data;
  assert.equal(pri.triaged, true);
  assert.equal(pri.items[0].draft_reply, 'Thanks Dana, approved.');
  assert.ok((await S.req('GET', '/api/windows/todos')).data.todos.some((x) => x.title === 'Sign off on Q1 promo calendar' && x.from_title === 'Promo calendar sign-off'));
  assert.ok((await S.req('GET', '/api/usage')).data.usage.some((u) => u.actor_type === 'mcp' && u.action === 'brief_saved'));
  assert.equal((await mcp(stevenToken, 'tools/call', { name: 'delete_everything', arguments: {} })).data.result.isError, true);
});

test('outbound actions wait for approval, then the agent carries them out', async () => {
  await call(stevenToken, 'draft_reply', { item_id: Number(stevenEmailId), body: 'Approved, thanks!' });
  const pending = (await S.req('GET', '/api/approvals')).data.approvals.find((a) => a.action_type === 'reply_email');
  assert.equal(pending.status, 'pending');
  assert.equal((await new Client().req('GET', '/api/agent/actions', { bearer: agentKey })).data.actions.length, 0);
  await S.req('POST', `/api/approvals/${pending.id}`, { body: { decision: 'approve' } });
  const actions = (await new Client().req('GET', '/api/agent/actions', { bearer: agentKey })).data.actions;
  assert.equal(actions.length, 1);
  assert.equal(actions[0].item_external_id, 'e1');
  assert.equal((await new Client().req('POST', `/api/agent/actions/${pending.id}/result`, { bearer: agentKey, body: { ok: true, detail: 'Sent' } })).data.status, 'done');
  // a malformed merge proposal is refused instead of getting stuck
  assert.equal((await new Client().req('POST', '/api/agent/approvals', { bearer: agentKey, body: { action_type: 'merge_contacts', title: 'x', payload: { keep_id: 1 } } })).status, 400);
});

test('the daily job proposes contact merges; approving archives (never deletes)', async () => {
  assert.equal((await new Client().req('GET', '/api/cron/daily')).status, 401);
  const ok = await new Client().req('GET', '/api/cron/daily', { bearer: 'test-cron-secret' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data.errors, []);
  const merge = (await S.req('GET', '/api/approvals')).data.approvals.find((a) => a.action_type === 'merge_contacts');
  assert.ok(merge);
  assert.equal((await S.req('POST', `/api/approvals/${merge.id}`, { body: { decision: 'approve' } })).data.status, 'done');
  const counts = await mod.db.q(`SELECT count(*) FILTER (WHERE archived_at IS NOT NULL)::int AS archived, count(*)::int AS total FROM items WHERE user_id = $1 AND kind = 'contact'`, [steven.id]);
  assert.deepEqual(counts[0], { archived: 1, total: 2 });
});

test('MCP OAuth: register, consent, PKCE token exchange, refresh', async () => {
  assert.ok((await new Client().req('GET', '/.well-known/oauth-authorization-server')).data.registration_endpoint.endsWith('/oauth/register'));
  assert.ok((await new Client().req('GET', '/.well-known/oauth-protected-resource/mcp')).data.resource.endsWith('/mcp'));
  const reg = await new Client().req('POST', '/oauth/register', { body: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } });
  assert.equal(reg.status, 201);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = { response_type: 'code', client_id: reg.data.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'mcp' };
  const anon = await new Client().req('GET', `/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /^\/login\?next=/);
  const consent = await S.req('GET', `/oauth/authorize?${new URLSearchParams(params)}`);
  assert.equal(consent.status, 200);
  const csrf = consent.data.match(/name="csrf" value="([^"]+)"/)[1];
  const code1 = new URL((await S.req('POST', '/oauth/authorize', { form: { ...params, csrf, decision: 'allow' } })).headers.get('location')).searchParams.get('code');
  assert.equal((await new Client().req('POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: code1, client_id: reg.data.client_id, redirect_uri: params.redirect_uri, code_verifier: 'wrong' } })).status, 400);
  const loc = new URL((await S.req('POST', '/oauth/authorize', { form: { ...params, csrf, decision: 'allow' } })).headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz');
  const tok = await new Client().req('POST', '/oauth/token', { form: { grant_type: 'authorization_code', code: loc.searchParams.get('code'), client_id: reg.data.client_id, redirect_uri: params.redirect_uri, code_verifier: verifier } });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  assert.equal((await mcp(tok.data.access_token, 'tools/call', { name: 'today_at_a_glance', arguments: {} })).data.result.isError, false);
  assert.equal((await new Client().req('POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: tok.data.refresh_token, client_id: reg.data.client_id } })).status, 200);
  assert.equal((await mcp(tok.data.access_token, 'tools/list')).status, 401, 'refresh rotates the old token out');
});

test('second user sees only their own data (dashboard, files, search, MCP)', async () => {
  for (const w of ['messages', 'contacts', 'priority', 'calendar', 'todos', 'meetings', 'approvals', 'waiting', 'files', 'brief', 'family', 'metrics', 'inventory', 'deductions', 'accounts']) {
    const r = await T.req('GET', `/api/windows/${w}`);
    assert.equal(r.status, 200);
    const s = JSON.stringify(r.data);
    for (const secret of ['Promo calendar', 'Valley ops', 'fillo-price-list', 'Sign off', 'Smithfield', 'Monogram', 'Dana', 'Concert', 'Emma']) {
      assert.ok(!s.includes(secret), `window ${w} leaked "${secret}" to the second user`);
    }
  }
  for (const qv of ['promo', 'phyllo', 'Dana', 'Valley', 'Smithfield', 'concert']) assert.equal((await T.req('GET', `/api/search?q=${encodeURIComponent(qv)}`)).data.results.length, 0, qv);
  assert.equal((await T.req('GET', `/api/items/${stevenEmailId}`)).status, 404);
  assert.equal((await T.req('GET', `/api/files/${stevenFileId}/download`)).status, 404);
  assert.equal((await T.req('DELETE', `/api/files/${stevenFileId}`)).status, 404);
  const sTodos = (await S.req('GET', '/api/windows/todos')).data.todos;
  assert.equal((await T.req('PATCH', `/api/todos/${sTodos[0].id}`, { body: { done: true } })).status, 404);
  const sAp = (await S.req('GET', '/api/approvals?status=all')).data.approvals;
  assert.equal((await T.req('POST', `/api/approvals/${sAp[0].id}`, { body: { decision: 'approve' } })).status, 404);
  const tt = (await T.req('POST', '/api/mcp-tokens', { body: { name: 'taylor' } })).data.token;
  assert.equal((await call(tt, 'search', { query: 'promo' })).length, 0);
  assert.equal((await call(tt, 'list_messages', {})).filter((m) => m.title !== 'Taylor only').length, 0);
  assert.equal((await call(tt, 'list_contacts', {})).length, 0);
  assert.equal((await call(tt, 'list_calendar', {})).length, 0);
  for (const [name, args] of [['get_item', { id: Number(stevenEmailId) }], ['read_file', { id: Number(stevenFileId) }], ['draft_reply', { item_id: Number(stevenEmailId), body: 'hi' }],
    ['flag_email', { item_id: Number(stevenEmailId), summary: 'x' }], ['propose_contact_cleanup', { action: 'archive_contacts', contact_ids: [Number(stevenEmailId)], reason: 'x' }]]) {
    assert.equal((await mcp(tt, 'tools/call', { name, arguments: args })).data.result.isError, true, name);
  }
  assert.doesNotMatch((await mcp(tt, 'tools/call', { name: 'get_brief', arguments: {} })).data.result.content[0].text, /overlap/);
  assert.equal((await T.req('GET', '/api/windows/rollout')).data.systems.length, 75, 'the company template is shared');
});

test('admin sees health and activity, never contents; adding a person is a settings task', async () => {
  assert.equal((await S.req('GET', '/api/admin/overview')).status, 403);
  const o = await A.req('GET', '/api/admin/overview');
  assert.equal(o.status, 200);
  const s = JSON.stringify(o.data);
  for (const secret of ['Promo calendar', 'Phyllo', 'Dana', 'Thanks Dana', 'Concert']) assert.ok(!s.includes(secret), `admin overview leaked "${secret}"`);
  assert.ok(o.data.users.find((u) => u.email === 'steven@test.local').claude_calls_30d > 0);
  assert.equal((await A.req('GET', '/api/search?q=promo')).data.results.length, 0);
  assert.equal((await A.req('POST', '/api/admin/users', { body: { name: 'Bad TZ', email: 'badtz', password: 'a-long-temporary-pass', timezone: 'America/NewYork' } })).status, 400);
  const add = await A.req('POST', '/api/admin/users', { body: { name: 'Jonathan', email: 'jonathan', password: 'a-long-temporary-pass', agent_name: 'Max' } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  assert.deepEqual(add.data.user.layout, ['brief', 'messages', 'calendar', 'priority', 'todos', 'approvals']);
  const J = new Client();
  await J.login('jonathan', 'a-long-temporary-pass');
  assert.equal((await J.req('GET', '/api/me')).data.user.agent_name, 'Max');
});
