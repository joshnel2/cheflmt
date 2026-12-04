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

// ------------------------------------------------------------------ December source plan
const ag = () => new Client();
async function keyFor(slugs, name = 'k') {
  const r = await S.req('POST', '/api/agent-keys', { body: { name, connector_ids: slugs } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.key;
}

test('source catalog: the new slugs exist and Steve gets the missing ones without renames', async () => {
  const { PERSONAL_SOURCES } = await import('../src/catalog.js');
  const slugs = PERSONAL_SOURCES.map((s) => s.slug);
  for (const s of ['outlook-work', 'teams', 'sharepoint', 'gmail', 'yahoo', 'google-calendar', 'icloud-calendar', 'apple-contacts', 'claude-meetings', 'fulfil',
    'outlook-calendar', 'imessage', 'voicemail', 'linkedin', 'mac-files', 'news', 'marlowe-family-calendar']) assert.ok(slugs.includes(s), s);
  const bySlug = Object.fromEntries(PERSONAL_SOURCES.map((s) => [s.slug, s]));
  assert.equal(bySlug.imessage.scope, 'personal');
  assert.equal(bySlug['mac-files'].scope, 'personal');
  for (const s of ['outlook-calendar', 'voicemail', 'linkedin', 'news']) assert.equal(bySlug[s].scope, 'work', s);
  // steven (seeded from the template) has every source
  const steven = await accounts.getProfile('steven');
  assert.deepEqual(new Set(steven.connectors.map((c) => c.slug)), new Set(slugs));
  // an older profile keeps its sources as they are and only gains the missing slugs
  const old = { connectors: [{ slug: 'gmail', label: 'My Gmail', scope: 'personal', status: 'healthy', push_count: 12 }, { slug: 'custom-x', label: 'Custom', scope: 'work' }] };
  const up = accounts.addMissingSources(old);
  assert.equal(up.connectors[0].label, 'My Gmail');
  assert.equal(up.connectors[0].push_count, 12);
  assert.ok(up.connectors.some((c) => c.slug === 'custom-x'));
  assert.equal(up.connectors.filter((c) => c.slug === 'gmail').length, 1);
  assert.equal(up.connectors.find((c) => c.slug === 'imessage').status, 'waiting');
  assert.equal(accounts.addMissingSources(up).connectors.length, up.connectors.length, 'running it again adds nothing');
  // the routine uses the calendar slugs that exist
  const { routines } = await import('../src/routines.js');
  const text = JSON.stringify(routines({ name: 'Steven', agent_name: 'Fred', timezone: 'America/New_York', settings: {} }));
  assert.ok(!text.includes('mac-calendar'));
  assert.ok(text.includes('icloud-calendar') && text.includes('marlowe-family-calendar'));
});

test('agent push: iMessage and news batches, dedup, archive keeps the row, grants, cursor and whoami', async () => {
  assert.equal((await S.req('POST', '/api/connectors', { body: { slug: 'news', label: 'Industry and commodity news', scope: 'work' } })).status, 201);
  const textKey = await keyFor(['imessage'], 'Mac: test');
  // a key for one source can't write to another
  const denied = await ag().req('POST', '/api/agent/items', { bearer: textKey, body: { connector: 'news', items: [{ kind: 'news', external_id: 'https://x.test/1', title: 'x' }] } });
  assert.equal(denied.status, 403);
  // cursor: never a credential, at most 500 characters
  for (const cursor of ['password=hunter2', 'Bearer abc', 'x'.repeat(501)]) {
    const r = await ag().req('POST', '/api/agent/items', { bearer: textKey, body: { connector: 'imessage', cursor, items: [{ kind: 'message', external_id: 'm-x', title: 'x' }] } });
    assert.equal(r.status, 400, cursor.slice(0, 20));
  }
  const at = (h) => new Date(Date.now() + h * 3600e3).toISOString();
  const texts = [
    { kind: 'message', external_id: 'imsg-1', title: 'Text', author: 'Emma', occurred_at: at(-0.5), body: 'Pickup at 5?', data: { direction: 'in', thread_id: 'chat-7', from_handle: '+15555550101', is_group: 'false', service: 'iMessage', extra_field: 'kept' } },
    { kind: 'message', external_id: 'imsg-2', title: 'Group', author: 'Family', occurred_at: at(-0.4), body: 'Dinner Sunday', data: { is_group: true, service: 'SMS' } },
  ];
  const p = await ag().req('POST', '/api/agent/items', { bearer: textKey, body: { connector: 'imessage', cursor: 'chat.db rowid 1200', items: texts } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.cursor, 'chat.db rowid 1200');
  // the same external_id again updates the row
  await ag().req('POST', '/api/agent/items', { bearer: textKey, body: { connector: 'imessage', items: [{ ...texts[0], body: 'Pickup at 5:30?' }] } });
  const who = await ag().req('GET', '/api/agent/whoami', { bearer: textKey });
  assert.equal(who.status, 200);
  assert.deepEqual(who.data.connectors.map((c) => c.slug), ['imessage']);
  const c = who.data.connectors[0];
  assert.equal(c.cursor, 'chat.db rowid 1200');
  assert.equal(c.status, 'healthy');
  assert.ok(c.last_push_at && c.push_count >= 3);
  // status reports can move the cursor too
  assert.equal((await ag().req('POST', '/api/agent/status', { bearer: textKey, body: { connector: 'imessage', status: 'healthy', cursor: 'chat.db rowid 1300' } })).status, 200);
  assert.equal((await ag().req('GET', '/api/agent/whoami', { bearer: textKey })).data.connectors[0].cursor, 'chat.db rowid 1300');

  const newsKey = await keyFor(['news'], 'News agent');
  const n = await ag().req('POST', '/api/agent/items', { bearer: newsKey, body: { connector: 'news', items: [
    { kind: 'news', external_id: 'https://news.test/pork', title: 'Pork cutout up 3%', body: 'Summary.', occurred_at: at(-2), data: { topic: 'commodities: pork', url: 'https://news.test/pork' } },
    { kind: 'news', external_id: 'https://news.test/old', title: 'Old story', occurred_at: at(-30), data: { topic: 'food industry', url: 'https://news.test/old' } },
  ] } });
  assert.equal(n.status, 200, JSON.stringify(n.data));
  await ag().req('POST', '/api/agent/items', { bearer: newsKey, body: { connector: 'news', items: [{ kind: 'news', external_id: 'https://news.test/old', title: 'Old story', archived: true, data: { url: 'https://news.test/old' } }] } });

  const msgs = (await S.req('GET', '/api/windows/messages?kind=message')).data.messages;
  const emma = msgs.filter((m) => /^Pickup at/.test(m.preview || ''));
  assert.equal(emma.length, 1, 'deduplicated by external_id');
  assert.equal(emma[0].preview, 'Pickup at 5:30?');
  assert.equal(emma[0].scope, 'personal');
  assert.equal(emma[0].is_group, false);
  assert.equal(emma[0].thread_id, 'chat-7');
  assert.equal(msgs.find((m) => m.title === 'Group').is_group, true);
  const news = (await S.req('GET', '/api/windows/news')).data.news;
  assert.ok(news.some((x) => x.title === 'Pork cutout up 3%' && x.scope === 'work'));
  assert.ok(!news.some((x) => x.title === 'Old story'), 'archived items are hidden');
  const tok = (await S.req('POST', '/api/mcp-tokens', { body: { name: 'plan' } })).data.token;
  const hits = await call(tok, 'search', { query: 'old story', kind: 'news' });
  assert.equal(hits.length, 0);
  // ...but the row is kept (archive, never delete)
  const all = await call(tok, 'search', { query: 'pork cutout', kind: 'news' });
  let kept = null;
  for (let id = all[0].id - 3; id <= all[0].id + 3 && !kept; id++) {
    const r = await mcp(tok, 'tools/call', { name: 'get_item', arguments: { id } });
    const it = r.data.result.isError ? null : JSON.parse(r.data.result.content[0].text);
    if (it && it.title === 'Old story') kept = it;
  }
  assert.ok(kept, 'the archived row is still there');
  assert.ok(kept.archived_at);
});

test('reminders land on the one to-do list once; inline due-date edits stick; no destroy', async () => {
  assert.equal((await S.req('POST', '/api/connectors', { body: { slug: 'icloud-calendar', label: 'iCloud / Apple Calendar', scope: 'personal' } })).status, 201);
  const k = await keyFor(['icloud-calendar'], 'Calendar agent');
  const due = new Date(Date.now() + 2 * 86400e3).toISOString();
  const rem = { kind: 'reminder', external_id: 'rem-1', title: 'Renew passport', starts_at: due };
  await ag().req('POST', '/api/agent/items', { bearer: k, body: { connector: 'icloud-calendar', items: [rem] } });
  await ag().req('POST', '/api/agent/items', { bearer: k, body: { connector: 'icloud-calendar', items: [rem] } });
  let todos = (await S.req('GET', '/api/windows/todos')).data.todos.filter((t) => t.title === 'Renew passport');
  assert.equal(todos.length, 1, 'one to-do per reminder');
  assert.equal(todos[0].source, 'reminder');
  assert.equal(todos[0].scope, 'personal');
  assert.equal(todos[0].source_label, 'iCloud / Apple Calendar');
  assert.ok(!('synced' in todos[0]));
  const id = todos[0].id;
  // edit the due date inline; re-sending the unchanged reminder keeps the edit
  assert.equal((await S.req('PATCH', `/api/todos/${id}`, { body: { due_at: '2030-01-15T17:00:00Z' } })).status, 200);
  await ag().req('POST', '/api/agent/items', { bearer: k, body: { connector: 'icloud-calendar', items: [rem] } });
  todos = (await S.req('GET', '/api/windows/todos')).data.todos;
  assert.equal(todos.find((t) => t.id === id).due_at, '2030-01-15T17:00:00.000Z');
  // completed at the source closes it
  await ag().req('POST', '/api/agent/items', { bearer: k, body: { connector: 'icloud-calendar', items: [{ ...rem, status: 'completed' }] } });
  assert.ok((await S.req('GET', '/api/windows/todos')).data.todos.find((t) => t.id === id).done_at);
  // every to-do shows its scope; added ones can be personal
  const added = await S.req('POST', '/api/todos', { body: { title: 'Call the vet', scope: 'personal' } });
  assert.equal(added.data.scope, 'personal');
  assert.ok((await S.req('GET', '/api/windows/todos')).data.todos.every((t) => t.scope === 'work' || t.scope === 'personal'));
  // "delete" archives
  assert.equal((await S.req('DELETE', `/api/todos/${added.data.id}`)).status, 200);
  assert.ok(!(await S.req('GET', '/api/windows/todos')).data.todos.some((t) => t.id === added.data.id));
});

test('news cron: needs CRON_SECRET; reads public feeds, skips a failing one, files headlines for people with a news source', async () => {
  delete process.env.CRON_SECRET;
  assert.equal((await new Client().req('GET', '/api/cron/news')).status, 503);
  process.env.CRON_SECRET = 'test-only-cron-value-0123456789';
  assert.equal((await new Client().req('GET', '/api/cron/news')).status, 401);
  assert.equal((await new Client().req('GET', '/api/cron/news', { bearer: 'wrong-value-wrong-value' })).status, 401);
  delete process.env.CRON_SECRET;

  const { runNewsJob, parseFeed } = await import('../src/news.js');
  const now = new Date().toUTCString();
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title>Pork cutout climbs on holiday demand</title><link>https://feeds.test/pork-1</link><pubDate>${now}</pubDate><description>&lt;p&gt;Packers &amp;amp; retailers&lt;/p&gt;</description></item>
    <item><title><![CDATA[Smithfield adds a hot dog line]]></title><link>https://feeds.test/smithfield</link><pubDate>${now}</pubDate><description>Plant news.</description></item>
  </channel></rss>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Boxed beef eases</title><link href="https://feeds.test/beef"/><updated>${new Date().toISOString()}</updated><summary>Choice down.</summary></entry></feed>`;
  assert.equal(parseFeed(rss)[0].summary, 'Packers & retailers');
  const feeds = [
    { name: 'Pork', topic: 'commodities: pork', url: 'https://feeds.test/rss' },
    { name: 'Beef', topic: 'commodities: beef', url: 'https://feeds.test/atom' },
    { name: 'Broken', topic: 'food industry', url: 'https://feeds.test/down' },
  ];
  const fetchImpl = async (url) => {
    if (url.endsWith('/down')) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => (url.endsWith('/rss') ? rss : atom) };
  };
  const r = await runNewsJob({ feeds, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.items, 3);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].feed, 'Broken');
  assert.ok(r.people >= 1);
  assert.ok(r.waiting_for_sign_in >= 1, 'steven has a news source but has not signed in yet');
  await runNewsJob({ feeds, fetchImpl }); // twice: no duplicates
  const news = (await S.req('GET', '/api/windows/news')).data.news;
  assert.equal(news.filter((x) => x.url === 'https://feeds.test/smithfield').length, 1);
  assert.equal(news.find((x) => x.url === 'https://feeds.test/smithfield').topic, 'watch: Smithfield');
  const src = (await S.req('GET', '/api/connectors')).data.connectors.find((c) => c.slug === 'news');
  assert.equal(src.status, 'healthy');
  assert.match(src.last_error, /Broken/);
  assert.equal((await accounts.getProfile('steven')).connectors.find((c) => c.slug === 'news').status, 'error');
  // every feed down: the job reports it and marks the source as an error, without throwing
  const down = await runNewsJob({ feeds, fetchImpl: async () => ({ ok: false, status: 500, text: async () => '' }) });
  assert.equal(down.ok, false);
  assert.equal((await S.req('GET', '/api/connectors')).data.connectors.find((c) => c.slug === 'news').status, 'error');
});

test('MCP read tools: new sources come back with source and scope; contacts archive opt-in; list_source_status', async () => {
  const tok = (await S.req('POST', '/api/mcp-tokens', { body: { name: 'reads' } })).data.token;
  const tools = (await mcp(tok, 'tools/list')).data.result.tools;
  const search = tools.find((t) => t.name === 'search');
  const schema = search.inputSchema || search.input_schema;
  for (const k of ['message', 'news', 'voicemail', 'linkedin', 'reminder']) assert.match(schema.properties.kind.description, new RegExp(k));
  assert.ok(!tools.some((t) => /delete|send_/.test(t.name)), 'no send or delete tools');
  const hits = await call(tok, 'search', { query: 'pickup', kind: 'message' });
  assert.ok(hits.length && hits.every((h) => h.source && h.scope));
  for (const [name, args] of [['list_messages', {}], ['list_calendar', {}], ['industry_news', {}], ['list_files', {}], ['list_todos', {}]]) {
    const rows = await call(tok, name, args);
    assert.ok(rows.length, name);
    assert.ok(rows.every((x) => x.scope === 'work' || x.scope === 'personal'), `${name} has scope`);
  }
  const contactKey = await keyFor(['apple-contacts'], 'Contacts agent');
  await ag().req('POST', '/api/agent/items', { bearer: contactKey, body: { connector: 'apple-contacts', items: [
    { kind: 'contact', external_id: 'k-arch', title: 'Zed Former', archived: true, data: { emails: 'zed@example.com', phones: ['+15555550123'], group: 'Old vendors' } },
    { kind: 'contact', external_id: 'k-live', title: 'Zoe Current', data: { emails: ['zoe@example.com', 'zoe@work.example'], company: 'Monogram', group: 'Customers' } },
  ] } });
  const live = await call(tok, 'list_contacts', { query: 'z' });
  assert.ok(live.some((c) => c.name === 'Zoe Current' && c.emails.length === 2 && c.group === 'Customers'));
  assert.ok(!live.some((c) => c.name === 'Zed Former'));
  const withArchived = await call(tok, 'list_contacts', { query: 'z', include_archived: true });
  const zed = withArchived.find((c) => c.name === 'Zed Former');
  assert.ok(zed && zed.archived_at && zed.emails[0] === 'zed@example.com');
  const st = await call(tok, 'list_source_status', {});
  const im = st.sources.find((s) => s.slug === 'imessage');
  assert.equal(im.status, 'healthy');
  assert.ok(im.last_push_at);
  assert.ok(Array.isArray(st.connections) && st.connections.every((c) => typeof c.connected === 'boolean'));
});

test('Connect a source: Setup needed without the key; secrets saved encrypted, never returned, logged or stored in the clear', async () => {
  const sources = await import('../src/sources.js');
  const SECRET = 'abcd-efgh-ijkl-mnop';
  const EMAIL = 'steve.test@icloud.example';
  const logged = [];
  const orig = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
  try {
    delete process.env.SOURCE_CREDENTIALS_KEY;
    let page = (await S.req('GET', '/api/connect')).data;
    assert.equal(page.setup.ready, false);
    assert.match(page.setup.message, /Setup needed/);
    assert.ok(page.providers.every((p) => p.state === 'setup_needed'));
    const refused = await S.req('POST', '/api/connect/apple', { body: { email: EMAIL, password: SECRET } });
    assert.equal(refused.status, 503);
    assert.equal(await repo.get('users/stevent/sources/apple.enc'), null, 'nothing saved without the key');
    process.env.SOURCE_CREDENTIALS_KEY = 'not-a-valid-key';
    assert.equal((await S.req('GET', '/api/connect')).data.setup.reason, 'invalid');

    // a throwaway key made for this test run only
    process.env.SOURCE_CREDENTIALS_KEY = crypto.randomBytes(32).toString('hex');
    assert.equal((await S.req('POST', '/api/connect/apple', { body: { email: 'not-an-email', password: SECRET } })).status, 400);
    const saved = await S.req('POST', '/api/connect/apple', { body: { email: EMAIL, password: SECRET } });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.ok(!JSON.stringify(saved.data).includes(SECRET));
    page = (await S.req('GET', '/api/connect')).data;
    const apple = page.providers.find((p) => p.id === 'apple');
    assert.equal(apple.state, 'connected');
    assert.ok(apple.connected_at);
    assert.equal(apple.account, 's•••@icloud.example');
    const pageText = JSON.stringify(page);
    assert.ok(!pageText.includes(SECRET) && !pageText.includes(EMAIL), 'the page never gets the secret or the full account back');
    assert.ok(apple.sources.some((s) => s.slug === 'apple-contacts'));
    // at rest: ciphertext only, bound to this person
    const blob = await repo.get('users/stevent/sources/apple.enc');
    for (const s of [SECRET, EMAIL, 'abcdefgh']) assert.ok(!blob.buf.toString('latin1').includes(s));
    const prof = JSON.stringify(await accounts.getProfile('stevent'));
    assert.ok(!prof.includes(SECRET) && !prof.includes(EMAIL));
    assert.ok(prof.includes('"connect"'), 'audit entry written');

    // Test connection: one CalDAV PROPFIND; only the status is reported
    const user = await accounts.getProfile('stevent');
    const seen = [];
    const ok = await sources.testConnection(user, 'apple', { fetchImpl: async (url, o) => { seen.push({ url, o }); return { status: 207, headers: new Headers() }; } });
    assert.equal(ok.ok, true);
    assert.equal(seen[0].url, 'https://caldav.icloud.com/');
    assert.equal(seen[0].o.method, 'PROPFIND');
    assert.equal(Buffer.from(seen[0].o.headers.Authorization.slice(6), 'base64').toString(), `${EMAIL}:${SECRET}`);
    const bad = await sources.testConnection(await accounts.getProfile('stevent'), 'apple', { fetchImpl: async () => ({ status: 401, headers: new Headers() }) });
    assert.equal(bad.ok, false);
    assert.ok(!JSON.stringify(bad).includes(SECRET));
    assert.equal((await S.req('GET', '/api/connect')).data.providers.find((p) => p.id === 'apple').last_test_ok, false);

    // Yahoo: IMAP LOGIN + LOGOUT, no mailbox opened
    assert.equal((await S.req('POST', '/api/connect/yahoo', { body: { email: 'steve@yahoo.example', password: 'qwer tyui asdf ghjk' } })).status, 201);
    const { EventEmitter } = await import('node:events');
    const wrote = [];
    const fake = () => {
      const s = new EventEmitter();
      s.write = (line) => { wrote.push(line); if (line.startsWith('a1 LOGIN')) setImmediate(() => s.emit('data', Buffer.from('a1 OK LOGIN completed\r\n'))); };
      s.end = () => {}; s.destroy = () => {}; s.setTimeout = () => {};
      setImmediate(() => s.emit('data', Buffer.from('* OK IMAP ready\r\n')));
      return s;
    };
    const y = await sources.testConnection(await accounts.getProfile('stevent'), 'yahoo', { imap: { connect: fake } });
    assert.equal(y.ok, true, y.message);
    assert.equal(wrote[0], 'a1 LOGIN "steve@yahoo.example" "qwertyuiasdfghjk"\r\n');
    assert.ok(!wrote.some((l) => /SELECT|EXAMINE|FETCH/.test(l)));

    // Replace and Disconnect are audited
    assert.equal((await S.req('POST', '/api/connect/apple', { body: { email: EMAIL, password: 'wxyz-wxyz-wxyz-wxyz' } })).data.replaced, true);
    assert.equal((await S.req('DELETE', '/api/connect/apple')).status, 200);
    assert.equal(await repo.get('users/stevent/sources/apple.enc'), null);
    page = (await S.req('GET', '/api/connect')).data;
    assert.equal(page.providers.find((p) => p.id === 'apple').state, 'not_connected');
    assert.deepEqual(page.audit.filter((a) => a.provider === 'apple').map((a) => a.action), ['disconnect', 'replace', 'connect']);
    assert.ok(page.audit.every((a) => a.who === 'stevent' && a.at && Object.keys(a).sort().join() === 'action,at,provider,who'));

    // Google / Microsoft: "Coming soon" until the app registration exists
    assert.equal(page.providers.find((p) => p.id === 'google').state, 'coming_soon');
    assert.equal(page.providers.find((p) => p.id === 'microsoft').state, 'coming_soon');
    const soon = await S.req('GET', '/api/connect/google/start');
    assert.equal(soon.status, 302);
    assert.match(soon.headers.get('location'), /^\/connect\?error=setup/);
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-placeholder';
    const start = await S.req('GET', '/api/connect/google/start');
    assert.equal(start.status, 302);
    const go = new URL(start.headers.get('location'));
    assert.equal(go.host, 'accounts.google.com');
    assert.match(go.searchParams.get('scope'), /gmail\.readonly/);
    assert.ok(!/gmail\.(send|modify|compose)|auth\/gmail(\s|$)|calendar(\s|$)/.test(go.searchParams.get('scope')), 'read-only scopes only');
    assert.equal(go.searchParams.get('redirect_uri'), `${BASE}/api/connect/google/callback`);
    const nonce = start.headers.getSetCookie().find((c) => c.startsWith('cc_connect=')).split(';')[0].split('=')[1];
    // a forged or swapped state is refused
    const forged = await S.req('GET', `/api/connect/google/callback?code=abc&state=${encodeURIComponent(go.searchParams.get('state').replace(/.$/, 'x'))}`, { headers: { Cookie: `${S.cookie}; cc_connect=${nonce}` } });
    assert.match(forged.headers.get('location'), /error=state/);
    // the code exchange (provider faked): refresh token saved encrypted, never shown
    const q = new URLSearchParams({ code: 'auth-code', state: go.searchParams.get('state') });
    const idTok = `x.${Buffer.from(JSON.stringify({ email: 'steve@gmail.example' })).toString('base64url')}.y`;
    const dest = await sources.oauthCallback(await accounts.getProfile('stevent'), 'google', q, decodeURIComponent(nonce), BASE,
      async () => ({ ok: true, json: async () => ({ refresh_token: 'rt-test-refresh-value', id_token: idTok, scope: 'x' }) }));
    assert.equal(dest, 'connected=google');
    const g = (await S.req('GET', '/api/connect')).data.providers.find((p) => p.id === 'google');
    assert.equal(g.state, 'connected');
    assert.equal(g.account, 's•••@gmail.example');
    assert.ok(!(await repo.get('users/stevent/sources/google.enc')).buf.toString('latin1').includes('rt-test-refresh-value'));
    const gt = await sources.testConnection(await accounts.getProfile('stevent'), 'google', { fetchImpl: async (u, o) => { assert.match(o.body, /grant_type=refresh_token/); return { ok: true, json: async () => ({ access_token: 'a' }) }; } });
    assert.equal(gt.ok, true);
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;

    // Claude sees connection status only
    const tok = (await S.req('POST', '/api/mcp-tokens', { body: { name: 'status' } })).data.token;
    const st = JSON.stringify(await call(tok, 'list_source_status', {}));
    assert.ok(st.includes('"provider":"google","label":"Gmail and Google Calendar"'));
    for (const s of [SECRET, 'rt-test-refresh-value', 'steve@gmail.example', 's•••@gmail', 'steve@yahoo.example', 'qwertyuiasdfghjk']) assert.ok(!st.includes(s), `MCP leaked ${s}`);

    // a Mac key for Messages: shown once, limited to imessage
    const mac = await S.req('POST', '/api/connect/imessage/keys', { body: { device: "Steve's MacBook" } });
    assert.equal(mac.status, 201);
    assert.deepEqual(mac.data.connectors, ['imessage']);
    assert.ok(mac.data.key.startsWith('cc_ak_'));
    page = (await S.req('GET', '/api/connect')).data;
    const macRow = page.imessage.keys.find((k) => k.name === "Mac: Steve's MacBook");
    assert.ok(macRow && macRow.prefix && !('hash' in macRow));
    assert.ok(!JSON.stringify(page).includes(mac.data.key));
    assert.equal((await ag().req('POST', '/api/agent/items', { bearer: mac.data.key, body: { connector: 'news', items: [{ kind: 'news', external_id: 'u', title: 'x' }] } })).status, 403);
    assert.equal((await S.req('DELETE', `/api/connect/imessage/keys/${macRow.id}`)).status, 200);
    assert.equal((await ag().req('GET', '/api/agent/whoami', { bearer: mac.data.key })).status, 401);
    // forwarding address: Setup needed until it is configured
    assert.equal(page.forwarding.state, 'setup_needed');

    // only signed-in people: not agent logins, not agent keys, not anonymous
    await accounts.createUser({ username: 'fredtest', name: 'Fred Test', password: PW, accountType: 'agent', finance: true });
    const F = new Client();
    await F.login('fredtest', PW);
    assert.equal((await F.req('GET', '/api/connect')).status, 403);
    assert.equal((await F.req('POST', '/api/connect/apple', { body: { email: EMAIL, password: SECRET } })).status, 403);
    const ftok = (await F.req('POST', '/api/mcp-tokens', { body: { name: 'fred' } })).data.token;
    assert.ok(!(await mcp(ftok, 'tools/list')).data.result.tools.some((t) => t.name === 'list_source_status'));
    assert.equal((await new Client().req('GET', '/api/connect')).status, 401);
    assert.equal((await new Client().req('GET', '/api/connect', { bearer: textKeyFromTest() })).status, 401);
  } finally {
    Object.assign(console, orig);
    delete process.env.SOURCE_CREDENTIALS_KEY;
  }
  for (const line of logged) for (const s of [SECRET, 'rt-test-refresh-value', 'qwertyuiasdfghjk', 'wxyz-wxyz']) assert.ok(!line.includes(s), 'a secret was logged');
});
function textKeyFromTest() { return agentKey; }
