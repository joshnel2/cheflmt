// Valley (Fulfil → Postgres) sync, queries and access control, end to end against a real Postgres and a fake Fulfil.
// Needs a throwaway Postgres: TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/postgres npm test
// (the test creates and drops its own database). Skipped when TEST_DATABASE_URL is not set.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';
import { createFakeFulfil } from './fake-fulfil.js';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const skip = !ADMIN_URL && 'set TEST_DATABASE_URL to run the Valley tests';
const DBNAME = `cheflmt_test_${process.pid}`;

const day = 86400e3;
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const ago = (n) => new Date(Date.parse(`${today}T00:00:00Z`) - n * day).toISOString().slice(0, 10);
const FROM = ago(150);
const PW = 'correct horse battery staple';

let fake, sync, queries, db, server, BASE, accounts;
const logs = [];
const realLog = console.log;
const realErr = console.error;

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async req(method, p, { body, bearer, headers = {} } = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetch(BASE + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    for (const c of r.headers.getSetCookie()) if (c.startsWith('cc_session=')) this.cookie = c.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
  }
  async login(u, pw = PW) {
    const r = await this.req('POST', '/api/auth/login', { body: { email: u, password: pw } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    this.csrf = r.data.csrf;
  }
}
const mcp = async (tok, method, params = {}) => (await new Client().req('POST', '/mcp', { bearer: tok, body: { jsonrpc: '2.0', id: 1, method, params } })).data;
const callTool = async (tok, name, args = {}) => {
  const r = await mcp(tok, 'tools/call', { name, arguments: args });
  return { error: r.result.isError ? r.result.content[0].text : null, data: r.result.isError ? null : JSON.parse(r.result.content[0].text) };
};

function seed(f) {
  f.define('company.company', ['party', 'currency']);
  f.define('currency.currency', ['code', 'name']);
  f.define('party.party', ['name', 'code', 'active']);
  f.define('product.category', ['name', 'parent']);
  f.define('product.uom', ['name', 'symbol']);
  f.define('product.product', ['code', 'name', 'type', 'active', 'cost_price', 'list_price', 'default_uom', 'template', 'categories', 'quantity']);
  f.define('stock.location', ['name', 'code', 'type', 'parent', 'active']);
  // no sale.channel, account.budget(.line), account.statement(.line), account.payment on this "instance"
  f.define('account.account.type', ['name', 'statement', 'receivable', 'payable', 'revenue', 'expense', 'stock']);
  f.define('account.account', ['code', 'name', 'kind', 'type', 'parent', 'active', 'debit', 'credit', 'balance', 'company']);
  f.define('account.journal', ['name', 'code', 'type']);
  f.define('account.fiscalyear', ['name', 'start_date', 'end_date', 'state', 'company']);
  f.define('account.period', ['name', 'start_date', 'end_date', 'fiscalyear', 'state', 'type']);
  f.define('sale.sale', ['number', 'reference', 'party', 'sale_date', 'state', 'channel', 'warehouse', 'currency', 'untaxed_amount', 'tax_amount', 'total_amount', 'invoice_state', 'shipment_state', 'company']);
  f.define('sale.line', ['sale', 'product', 'description', 'type', 'quantity', 'unit_price', 'amount']);
  f.define('stock.shipment.out', ['number', 'customer', 'state', 'planned_date', 'effective_date', 'warehouse']);
  f.define('stock.shipment.out.return', ['number', 'customer', 'state', 'planned_date', 'effective_date', 'warehouse']);
  f.define('stock.shipment.in', ['number', 'supplier', 'state', 'planned_date', 'effective_date', 'warehouse']);
  f.define('stock.move', ['product', 'quantity', 'from_location', 'to_location', 'planned_date', 'effective_date', 'state', 'unit_price', 'cost_price', 'shipment', 'origin']);
  f.define('purchase.purchase', ['number', 'reference', 'party', 'purchase_date', 'state', 'warehouse', 'currency', 'untaxed_amount', 'tax_amount', 'total_amount', 'invoice_state', 'shipment_state', 'company']);
  f.define('purchase.line', ['purchase', 'product', 'description', 'type', 'quantity', 'unit_price', 'amount', 'delivery_date']);
  // this "instance" has no due_date, amount_to_pay_today, balance or payment_term_date on invoices
  f.define('account.invoice', INVOICE_FIELDS);
  f.define('account.invoice.line', ['invoice', 'product', 'account', 'description', 'type', 'quantity', 'unit_price', 'amount', 'origin']);
  f.define('account.move', ['number', 'date', 'period', 'journal', 'state', 'origin', 'company']);
  // and move lines can only be searched by move.date (no "date" field) and have no company (it comes from the account)
  f.define('account.move.line', ['move', 'account', 'party', 'debit', 'credit', 'maturity_date', 'reconciliation', 'state', 'description']);

  // Two companies in one Fulfil instance: Valley (1) and a sister company (2) whose records must never be counted.
  f.put('company.company', { id: 1, party: 1, currency: 1 });
  f.put('company.company', { id: 2, party: 2, currency: 1 });
  f.put('party.party', { id: 2, name: 'Sister Holdings Co', active: true });
  f.put('currency.currency', { id: 1, code: 'USD', name: 'US Dollar' });
  f.put('party.party', { id: 1, name: 'Valley Food Storage', active: true });
  f.put('party.party', { id: 10, name: 'Smithfield Provisions', code: 'C10', active: true });
  f.put('party.party', { id: 11, name: 'Jane Prepper', active: true });
  f.put('party.party', { id: 12, name: 'Bulk Grain Supplier', active: true });
  f.put('party.party', { id: 13, name: 'Old Inactive Co', active: false });
  f.put('product.product', { id: 100, code: 'VFS-72HR', name: '72 Hour Kit', type: 'goods', active: true, cost_price: '20.00', list_price: '60.00', categories: [] });
  f.put('product.product', { id: 101, code: 'VFS-BEEF', name: 'Freeze Dried Beef', type: 'goods', active: true, cost_price: '15.00', list_price: '40.00', categories: [] });
  f.put('stock.location', { id: 5, name: 'Main Warehouse', code: 'WH', type: 'warehouse', active: true });
  f.put('stock.location', { id: 6, name: 'Customers', type: 'customer', active: true });
  f.put('account.account', { id: 200, code: '1100', name: 'Accounts Receivable', kind: 'receivable', active: true, debit: '600', credit: '0', balance: '600' });
  f.put('account.account', { id: 201, code: '4000', name: 'Sales', kind: 'revenue', active: true, debit: '0', credit: '600', balance: '-600' });
  f.put('account.account', { id: 202, code: '2000', name: 'Accounts Payable', kind: 'payable', active: true, debit: '0', credit: '300', balance: '-300' });
  f.put('account.account', { id: 203, code: '1010', name: 'Operating Checking', kind: 'other', active: true, debit: '1000', credit: '0', balance: '1000' });
  f.put('account.account', { id: 204, code: '3000', name: 'Owner Contributions', kind: 'other', active: true, debit: '0', credit: '1000', balance: '-1000' });
  f.put('account.account', { id: 205, code: '5000', name: 'Cost of Goods Sold', kind: 'expense', active: true, debit: '200', credit: '0', balance: '200' });
  f.put('account.account', { id: 206, code: '1200', name: 'Inventory', kind: 'stock', active: true, debit: '0', credit: '200', balance: '-200' });
  f.put('account.journal', { id: 1, name: 'Revenue', code: 'REV', type: 'revenue' });
  f.put('account.fiscalyear', { id: 1, name: '2026', start_date: '2026-01-01', end_date: '2026-12-31', state: 'open' });

  // Sales: one too old (excluded), one old but still open (included), one shipped+invoiced, one open recent.
  f.put('sale.sale', { id: 900, number: 'SO900', party: 10, sale_date: ago(200), state: 'done', untaxed_amount: '999.00', total_amount: '999.00' });
  f.put('sale.sale', { id: 901, number: 'SO901', party: 10, sale_date: ago(190), state: 'processing', untaxed_amount: '50.00', total_amount: '50.00', shipment_state: 'waiting', invoice_state: 'none' });
  f.put('sale.sale', { id: 1000, number: 'SO1000', reference: 'PO-SMITH-77', party: 10, sale_date: ago(110), state: 'done', untaxed_amount: '600.00', total_amount: '600.00', shipment_state: 'sent', invoice_state: 'paid' });
  f.put('sale.sale', { id: 1001, number: 'SO1001', party: 11, sale_date: ago(5), state: 'confirmed', untaxed_amount: '120.00', total_amount: '120.00', shipment_state: 'waiting', invoice_state: 'none' });
  f.put('sale.line', { id: 1, sale: 900, product: 100, quantity: '10', unit_price: '99.9', amount: '999.00', type: 'line' });
  f.put('sale.line', { id: 2, sale: 901, product: 101, quantity: '1', unit_price: '50', amount: '50.00', type: 'line' });
  f.put('sale.line', { id: 3, sale: 1000, product: 100, description: 'Kits for Smithfield', quantity: '10', unit_price: '60', amount: '600.00', type: 'line' });
  f.put('sale.line', { id: 4, sale: 1001, product: 101, quantity: '3', unit_price: '40', amount: '120.00', type: 'line' });
  f.put('stock.shipment.out', { id: 300, number: 'OUT300', customer: 10, state: 'done', planned_date: ago(109), effective_date: ago(109), warehouse: 5 });
  f.put('stock.move', { id: 400, product: 100, quantity: '10', from_location: 5, to_location: 6, planned_date: ago(109), effective_date: ago(109), state: 'done', cost_price: '20', shipment: 'stock.shipment.out,300' });

  f.put('purchase.purchase', { id: 7000, number: 'PO7000', party: 12, purchase_date: ago(30), state: 'confirmed', untaxed_amount: '300.00', total_amount: '300.00' });
  f.put('purchase.line', { id: 1, purchase: 7000, product: 101, quantity: '20', unit_price: '15', amount: '300.00', type: 'line' });
  f.put('stock.shipment.in', { id: 8000, number: 'IN8000', supplier: 12, state: 'assigned', planned_date: ago(10), warehouse: 5 });

  // Invoices: an AR invoice 100 days old, an old-style credit note, a supplier bill.
  f.put('account.invoice', { id: 5000, number: 'INV5000', type: 'out', party: 10, invoice_date: ago(100), state: 'posted', untaxed_amount: '600.00', total_amount: '600.00', amount_to_pay: '600.00' });
  f.put('account.invoice', { id: 5001, number: 'CN5001', type: 'out_credit_note', party: 10, invoice_date: ago(90), state: 'paid', untaxed_amount: '50.00', total_amount: '50.00', amount_to_pay: '0' });
  f.put('account.invoice', { id: 5002, number: 'BILL5002', type: 'in', party: 12, invoice_date: ago(3), state: 'posted', untaxed_amount: '300.00', total_amount: '300.00', amount_to_pay: '300.00' });
  f.put('account.invoice.line', { id: 1, invoice: 5000, product: 100, account: 201, quantity: '10', unit_price: '60', amount: '600.00', type: 'line' });
  f.put('account.invoice.line', { id: 2, invoice: 5001, product: 100, account: 201, quantity: '1', unit_price: '50', amount: '50.00', type: 'line' });
  f.put('account.invoice.line', { id: 3, invoice: 5002, product: 101, quantity: '20', unit_price: '15', amount: '300.00', type: 'line' });
  f.put('account.move', { id: 9000, number: 'M9000', date: ago(100), journal: 1, state: 'posted' });
  f.put('account.move.line', { id: 1, move: 9000, account: 200, party: 10, debit: '600', credit: '0', description: 'Smithfield invoice' });
  f.put('account.move.line', { id: 2, move: 9000, account: 201, party: 10, debit: '0', credit: '600' });
  f.put('account.move', { id: 9001, number: 'M9001', date: ago(100), journal: 1, state: 'posted' });
  f.put('account.move.line', { id: 3, move: 9001, account: 205, debit: '200', credit: '0' });
  f.put('account.move.line', { id: 4, move: 9001, account: 206, debit: '0', credit: '200' });
  f.put('account.move', { id: 9002, number: 'M9002', date: ago(140), journal: 1, state: 'posted' });
  f.put('account.move.line', { id: 5, move: 9002, account: 203, debit: '1000', credit: '0' });
  f.put('account.move.line', { id: 6, move: 9002, account: 204, debit: '0', credit: '1000' });
  f.stock.set('5:100', 10);

  // Every Valley document carries company 1 (move lines get theirs from the account).
  for (const [model, ids] of [['account.account', [200, 201, 202, 203, 204, 205, 206]], ['sale.sale', [901, 1000, 1001]], ['purchase.purchase', [7000]],
    ['account.invoice', [5000, 5001, 5002]], ['account.move', [9000, 9001, 9002]], ['account.fiscalyear', [1]]]) {
    for (const id of ids) f.put(model, { id, company: 1 });
  }
  // The sister company: its own receivable, sale, invoice and journal entry (same account codes as Valley's).
  f.put('account.account', { id: 210, code: '1100', name: 'Accounts Receivable', kind: 'receivable', active: true, debit: '7000', credit: '0', balance: '7000', company: 2 });
  f.put('account.account', { id: 211, code: '4000', name: 'Sales', kind: 'revenue', active: true, debit: '0', credit: '7000', balance: '-7000', company: 2 });
  f.put('account.account', { id: 212, code: '1010', name: 'Sister Checking', kind: 'other', active: true, debit: '0', credit: '932000', balance: '-932000', company: 2 });
  f.put('sale.sale', { id: 1100, number: 'SO1100', party: 11, sale_date: ago(20), state: 'done', untaxed_amount: '7000.00', total_amount: '7000.00', company: 2 });
  f.put('account.invoice', { id: 5100, number: 'SIS5100', type: 'out', party: 11, invoice_date: ago(20), state: 'posted', untaxed_amount: '7000.00', total_amount: '7000.00', amount_to_pay: '7000.00', company: 2 });
  f.put('account.move', { id: 9100, number: 'M9100', date: ago(20), journal: 1, state: 'posted', company: 2 });
  f.put('account.move.line', { id: 7, move: 9100, account: 210, party: 11, debit: '7000', credit: '0' });
  f.put('account.move.line', { id: 8, move: 9100, account: 211, party: 11, debit: '0', credit: '7000' });
}

const INVOICE_FIELDS = ['number', 'reference', 'type', 'party', 'invoice_date', 'accounting_date', 'state', 'currency', 'untaxed_amount', 'tax_amount', 'total_amount', 'amount_to_pay', 'move', 'company'];

const client = () => new (sync.FulfilClientForTests)();

before(async () => {
  if (skip) return;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DBNAME}`);
  await admin.query(`CREATE DATABASE ${DBNAME}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DBNAME}`;
  fake = createFakeFulfil();
  seed(fake);
  Object.assign(process.env, {
    DATABASE_URL: u.toString(),
    FINANCE_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    FULFIL_BASE_URL: await fake.listen(),
    FULFIL_API_KEY: 'test-key',
    FULFIL_BACKFILL_FROM: FROM,
    FULFIL_PAGE_SIZE: '2', // tiny pages so paging and checkpoints are exercised
    CRON_SECRET: 'a-test-cron-secret-1234567890',
    DATA_DIR: 'memory',
  });
  delete process.env.GITHUB_TOKEN;
  delete process.env.VERCEL;
  // Capture everything printed so the test can prove no record contents are logged.
  console.log = (...a) => { logs.push(a.join(' ')); };
  console.error = (...a) => { logs.push(a.join(' ')); };

  const mod = await import('../src/finance/sync.js');
  const { FulfilClient } = await import('../src/finance/fulfil.js');
  const cfg = () => ({ baseUrl: process.env.FULFIL_BASE_URL, apiKey: 'test-key', minIntervalMs: 0, backoffMs: 1 });
  sync = { ...mod, FulfilClientForTests: class extends FulfilClient { constructor() { super(cfg()); } } };
  queries = await import('../src/finance/queries.js');
  db = await import('../src/finance/db.js');
  const { handle } = await import('../src/router.js');
  accounts = await import('../src/accounts.js');
  server = http.createServer(handle);
  await new Promise((r) => server.listen(0, r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  await accounts.bootstrap();
  await accounts.createUser({ username: 'boss', name: 'Boss Admin', password: PW, role: 'admin' });
  await accounts.createUser({ username: 'plain', name: 'Plain User', password: PW });
});

after(async () => {
  console.log = realLog;
  console.error = realErr;
  if (skip) return;
  server?.close();
  await fake?.close();
  await db?.closePool();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DBNAME}`);
  await admin.end();
});

test('backfill pulls the window plus open documents, skips missing models and fields, and finishes', { skip }, async () => {
  fake.state.fail429 = 1; // the first call is rate-limited and retried
  let r;
  for (let i = 0; i < 5; i++) {
    r = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const st = new Map((await db.query('SELECT * FROM valley.sync_state')).rows.map((x) => [x.model, x]));
  for (const k of ['sale_channel', 'budget', 'budget_line', 'statement', 'statement_line', 'payment']) assert.equal(st.get(k).phase, 'unavailable', k);
  for (const k of ['party', 'sale', 'sale_line', 'invoice', 'move_line', 'purchase']) assert.equal(st.get(k).phase, 'incremental', k);
  assert.deepEqual(st.get('invoice').invalid_fields, ['due_date', 'amount_to_pay_today', 'balance', 'residual', 'untaxed_amount_to_pay', 'payment_term_date']);
  assert.deepEqual(st.get('invoice').fields_synced.filter((x) => ['company_id', 'company', 'move', 'amount_to_pay'].includes(x)).sort(), ['amount_to_pay', 'company', 'move']);
  assert.deepEqual(st.get('move_line').invalid_fields, ['date', 'company'], 'move lines take their company from the account');
  assert.equal(st.get('move_line').domain_variant, 1, 'fell back to searching move lines by move.date');

  const sales = (await db.query('SELECT id FROM valley.sale ORDER BY id')).rows.map((x) => x.id);
  assert.deepEqual(sales, [901, 1000, 1001, 1100], 'old closed order excluded; old open order included');
  assert.deepEqual((await db.query('SELECT id FROM valley.sale_line ORDER BY id')).rows.map((x) => x.id), [2, 3, 4]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM valley.party')).rows[0].n, 6, 'inactive parties too');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM valley.move_line')).rows[0].n, 8);
  assert.equal((await db.query('SELECT company_id FROM valley.invoice WHERE id = 5100')).rows[0].company_id, 2);
});

test('sensitive columns are encrypted at rest', { skip }, async () => {
  const p = (await db.query('SELECT name_enc FROM valley.party WHERE id = 10')).rows[0].name_enc;
  assert.ok(Buffer.isBuffer(p) && !p.toString('latin1').includes('Smithfield'));
  const { open } = await import('../src/finance/secure.js');
  assert.equal(open(p), 'Smithfield Provisions');
  const s = (await db.query('SELECT reference_enc FROM valley.sale WHERE id = 1000')).rows[0].reference_enc;
  assert.ok(!s.toString('latin1').includes('PO-SMITH'));
  const dump = JSON.stringify((await db.query('SELECT * FROM valley.sale_line')).rows);
  assert.ok(!dump.includes('Kits for Smithfield'));
});

test('incremental sync picks up edits and new records; weekly removes deletions', { skip }, async () => {
  fake.put('sale.sale', { id: 1001, state: 'processing' });
  fake.put('sale.sale', { id: 1002, number: 'SO1002', party: 11, sale_date: ago(1), state: 'confirmed', untaxed_amount: '80.00', create_date: Date.now() });
  const r = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(r.ok, true);
  const rows = new Map((await db.query('SELECT id, state, untaxed_amount FROM valley.sale')).rows.map((x) => [x.id, x]));
  assert.equal(rows.get(1001).state, 'processing');
  assert.equal(rows.get(1002).untaxed_amount, '80.00');

  fake.remove('sale.sale', 1002);
  const w = await sync.runWeekly({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal((await db.query('SELECT 1 FROM valley.sale WHERE id = 1002')).rowCount, 0);
  assert.equal((await db.query('SELECT 1 FROM valley.sale WHERE id = 1001')).rowCount, 1);
});

test('nightly: balances, inventory value, AR/AP aging', { skip }, async () => {
  const r = await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const inv = (await db.query('SELECT * FROM valley.inventory_snapshot')).rows;
  assert.equal(inv.length, 1);
  assert.equal(Number(inv[0].value), 200);
  const ar = (await db.query("SELECT * FROM valley.aging_snapshot WHERE side = 'out' AND party_id = 10")).rows[0];
  assert.equal(Number(ar.d90_plus), 600);
  const bal = (await db.query('SELECT count(DISTINCT as_of)::int AS n FROM valley.account_balance')).rows[0].n;
  assert.equal(bal, 1, 'only today: Fulfil ignores a date on balance reads, so no dated "opening" read is made');
});

test('queries: overview, sales, AR/AP, purchasing, inventory, customers, ledger', { skip }, async () => {
  const o = await queries.overview({});
  assert.equal(o.company, 'Valley Food Storage');
  assert.equal(o.receivables.open_total, 600);
  assert.equal(o.receivables.over_60_days_past_due, 600);
  assert.equal(o.payables.open_total, 300);
  assert.equal(o.inventory.value, 200);
  assert.equal(o.shipped_not_invoiced.count, 0);

  const s = await queries.sales({ from: FROM, to: today, group_by: 'customer' });
  assert.equal(s.totals.invoiced_revenue, 550, 'credit note subtracted');
  assert.equal(s.rows[0].customer, 'Smithfield Provisions');
  const m = await queries.sales({ from: FROM, to: today, group_by: 'month' });
  assert.ok(m.rows.length >= 2);

  const ar = await queries.receivables({});
  assert.equal(ar.aging.d90_plus, 600);
  assert.equal(ar.largest_customers[0].name, 'Smithfield Provisions');
  const ap = await queries.payables({});
  assert.equal(ap.aging.total, 300);
  assert.equal(ap.largest_suppliers[0].name, 'Bulk Grain Supplier');

  const p = await queries.purchasing({ from: FROM, to: today });
  assert.equal(p.open_purchase_orders.untaxed, 300);
  assert.equal(p.late_receipts[0].number, 'IN8000');

  const i = await queries.inventory({ query: '72' });
  assert.equal(i.top_products_by_value[0].sku, 'VFS-72HR');

  const c = await queries.customers({ query: 'smith', from: FROM, to: today });
  assert.equal(c.customers.length, 1);
  assert.equal(c.customers[0].invoiced_revenue, 550);
  const one = await queries.customer({ customer_id: 10, from: FROM, to: today });
  assert.equal(one.open_invoices[0].open, 600);

  const l = await queries.ledger({ from: FROM, to: today });
  assert.equal(l.totals_by_category.revenue, -600);
  assert.equal(l.totals_by_category.ar, 600);
  const oo = await queries.openOrders({});
  assert.equal(oo.open_orders, 2);
});

test('access: agent accounts see only Valley tools; people need the finance permission', { skip }, async () => {
  const A = new Client();
  await A.login('boss');
  for (const [username, name] of [['fred', 'Fred'], ['valley-agent', 'Valley Agent']]) {
    const r = await A.req('POST', '/api/admin/users', { body: { username, name, password: PW, account_type: 'agent' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.user.kind, 'agent');
    assert.equal(r.data.user.finance, true);
  }
  const F = new Client();
  await F.login('fred');
  const tok = (await F.req('POST', '/api/mcp-tokens', { body: { name: 'Fred' } })).data.token;
  const list = (await mcp(tok, 'tools/list')).result.tools.map((t) => t.name);
  assert.ok(list.length >= 10 && list.every((n) => n.startsWith('valley_')), list.join(','));
  const init = (await mcp(tok, 'initialize', { protocolVersion: '2025-06-18' })).result;
  assert.match(init.instructions, /read-only access to Valley Food Storage/);
  const ov = await callTool(tok, 'valley_overview');
  assert.equal(ov.error, null);
  assert.equal(ov.data.receivables.open_total, 600);
  assert.match((await callTool(tok, 'search', { query: 'x' })).error, /Unknown tool/);
  assert.match((await callTool(tok, 'add_todo', { title: 'x' })).error, /Unknown tool/);
  assert.equal((await F.req('POST', '/api/connectors', { body: { slug: 'gmail' } })).status, 403);
  assert.equal((await F.req('POST', '/api/agent-keys', { body: { name: 'x', connectors: ['gmail'] } })).status, 403);
  assert.equal((await F.req('GET', '/api/admin/valley/sync')).status, 403);

  // The second agent connects the same way.
  const V = new Client();
  await V.login('valley-agent');
  const vtok = (await V.req('POST', '/api/mcp-tokens', { body: { name: 'Valley Agent' } })).data.token;
  assert.equal((await callTool(vtok, 'valley_customers', { query: 'smith' })).data.customers[0].name, 'Smithfield Provisions');

  // Full read access for agents: every tool listed is a read-only Valley tool, and each answers with the sync time
  // and the account-mapping status (so estimates can be labelled).
  const tools = (await mcp(vtok, 'tools/list')).result.tools;
  assert.ok(tools.every((t) => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false));
  for (const t of ['valley_orders', 'valley_invoices', 'valley_purchase_orders', 'valley_suppliers', 'valley_dashboard_page', 'valley_inventory', 'valley_cash_forecast', 'valley_margin', 'valley_purchasing']) {
    assert.ok(tools.some((x) => x.name === t), `agents see ${t}`);
  }
  const noArgs = { valley_customer: { customer_id: 10 }, valley_dashboard_page: { section: 'overview' } };
  for (const t of tools) {
    const r = await callTool(vtok, t.name, noArgs[t.name] || {});
    assert.equal(r.error, null, `${t.name}: ${r.error}`);
    assert.ok('data_synced_at' in r.data && r.data.account_mapping && typeof r.data.account_mapping.estimate === 'boolean', `${t.name} carries sync time and account_mapping`);
  }
  const so = (await callTool(vtok, 'valley_orders', { number: 'so1000' })).data;
  assert.equal(so.orders.length, 1);
  assert.equal(so.orders[0].customer, 'Smithfield Provisions');
  assert.equal(so.orders[0].customer_reference, 'PO-SMITH-77');
  assert.deepEqual(so.orders[0].lines.map((l) => [l.sku, l.quantity, l.amount, l.description]), [['VFS-72HR', 10, 600, 'Kits for Smithfield']]);
  const openSo = (await callTool(vtok, 'valley_orders', { status: 'open' })).data;
  assert.deepEqual(openSo.orders.map((o) => o.number).sort(), ['SO1001', 'SO901']);
  assert.deepEqual((await callTool(vtok, 'valley_orders', { customer_id: 10, from: FROM, to: today })).data.orders.map((o) => o.number), ['SO1000']);
  const ar = (await callTool(vtok, 'valley_invoices', {})).data;
  assert.equal(ar.open_total, 600);
  assert.equal(ar.invoices[0].number, 'INV5000');
  assert.ok(ar.invoices[0].days_past_due >= 99);
  const cn = (await callTool(vtok, 'valley_invoices', { status: 'all', number: 'CN5001' })).data.invoices[0];
  assert.equal(cn.credit_note, true);
  assert.equal(cn.total, -50);
  assert.equal(cn.lines[0].amount, -50);
  const ap = (await callTool(vtok, 'valley_invoices', { side: 'supplier' })).data;
  assert.deepEqual(ap.invoices.map((i) => [i.number, i.supplier, i.open]), [['BILL5002', 'Bulk Grain Supplier', 300]]);
  const po = (await callTool(vtok, 'valley_purchase_orders', { number: 'PO7000' })).data.purchase_orders[0];
  assert.equal(po.supplier, 'Bulk Grain Supplier');
  assert.equal(po.lines[0].quantity, 20);
  const sup = (await callTool(vtok, 'valley_suppliers', { query: 'grain' })).data.suppliers;
  assert.deepEqual(sup.map((s) => [s.supplier_id, s.open_payable]), [[12, 300]]);
  assert.match((await callTool(vtok, 'valley_invoices', { side: 'both' })).error, /side must be one of/);
  assert.match((await callTool(vtok, 'valley_dashboard_page', { section: 'admin' })).error, /section must be one of/);
  const vinit = (await mcp(vtok, 'initialize', { protocolVersion: '2025-06-18' })).result;
  assert.match(vinit.instructions, /Estimate - account mapping not confirmed/);

  // A person without finance sees no Valley tools until an admin grants it.
  const P = new Client();
  await P.login('plain');
  const ptok = (await P.req('POST', '/api/mcp-tokens', { body: { name: 'Claude' } })).data.token;
  assert.ok(!(await mcp(ptok, 'tools/list')).result.tools.some((t) => t.name.startsWith('valley_')));
  assert.match((await callTool(ptok, 'valley_overview')).error, /Unknown tool/);
  assert.equal((await A.req('PATCH', '/api/admin/users/plain', { body: { finance: true } })).data.finance, true);
  assert.equal((await callTool(ptok, 'valley_overview')).error, null);
  assert.ok((await mcp(ptok, 'tools/list')).result.tools.some((t) => t.name === 'search'), 'people keep their personal tools');
  await A.req('PATCH', '/api/admin/users/plain', { body: { finance: false } });
  assert.match((await callTool(ptok, 'valley_overview')).error, /Unknown tool/);

  // Disabling an agent cuts it off.
  await A.req('PATCH', '/api/admin/users/fred', { body: { disabled: true } });
  assert.equal((await new Client().req('POST', '/mcp', { bearer: tok, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401);

  // Admin sees sync progress (no figures).
  const st = await A.req('GET', '/api/admin/valley/sync');
  assert.equal(st.status, 200);
  assert.ok(!JSON.stringify(st.data).includes('Smithfield'));
});

test('analysis: margin, cash forecast, statements, exceptions', { skip }, async () => {
  const an = await import('../src/finance/analysis.js');
  const m = await an.margin({ from: FROM, to: today });
  assert.equal(m.basis, 'ledger', 'COGS accounts exist, so the ledger is used');
  assert.equal(m.totals.ledger.revenue, 600);
  assert.equal(m.totals.ledger.cogs, 200);
  assert.equal(m.totals.estimate.revenue, 550, 'credit note subtracted');
  assert.equal(m.totals.estimate.cogs, 180, 'shipment cost 20 x 10, less the credited unit at product cost');
  assert.equal(m.top_products[0].sku, 'VFS-72HR');

  const f = await an.forecast({});
  assert.equal(f.starting_cash, 1000, 'cash account picked from its name');
  assert.equal(f.weeks.length, 13);
  assert.equal(f.weeks[0].includes_overdue_receivables, 600);
  assert.equal(f.other_weekly, 0);
  assert.equal(f.weeks.at(-1).closing, 1000 + 600 + 170 - 300 - 300, 'AR + open orders in, AP + open POs out');
  assert.equal(f.weeks_below_zero, 0);
  assert.equal((await an.forecast({ other_weekly: 200 })).weeks_below_zero > 0, true, 'an override flows through');

  const st = await an.statements({ from: FROM, to: today });
  assert.equal(st.income_statement.total.revenue, 600);
  assert.equal(st.income_statement.total.gross_profit, 400);
  assert.equal(st.balance_sheet.cash, 1000);
  const arCheck = st.reconciliation.find((x) => x.check.startsWith('Receivables'));
  assert.equal(arCheck.ok, true, JSON.stringify(arCheck));

  const b = await an.budget({});
  assert.equal(b.available, false, 'this instance has no budget module');
  assert.equal(b.empty_state, 'No budget entered in Fulfil yet');
  // A budget with no amounts entered is the same empty state, not a table of zeros; amounts make it appear.
  await db.query("UPDATE valley.sync_state SET phase = 'incremental' WHERE model IN ('budget', 'budget_line')");
  try {
    const acct = (await db.query('SELECT id FROM valley.account ORDER BY id LIMIT 1')).rows[0].id;
    await db.query('INSERT INTO valley.budget (id, name, start_date, end_date) VALUES (900, $1, $2, $3)', ['FY plan', ago(30), ago(-300)]);
    await db.query('INSERT INTO valley.budget_line (id, budget_id, account_id, amount) VALUES (901, 900, $1, 0)', [acct]);
    const empty = await an.budget({});
    assert.equal(empty.available, false);
    assert.equal(empty.empty_state, 'No budget entered in Fulfil yet');
    assert.match(empty.note, /FY plan has no amounts/);
    await db.query('UPDATE valley.budget_line SET amount = 1200 WHERE id = 901');
    const full = await an.budget({});
    assert.equal(full.available, true);
    assert.equal(full.budgets[0].lines[0].budget_full, 1200);
  } finally {
    await db.query('DELETE FROM valley.budget_line WHERE id = 901');
    await db.query('DELETE FROM valley.budget WHERE id = 900');
    await db.query("UPDATE valley.sync_state SET phase = 'unavailable' WHERE model IN ('budget', 'budget_line')");
  }

  const { exceptions, THRESHOLDS } = await import('../src/finance/exceptions.js');
  const keep = { ...THRESHOLDS };
  Object.assign(THRESHOLDS, { ar_customer_over_60: 100, ar_over_90_total: 100 });
  try {
    const ex = await exceptions({});
    const titles = ex.items.map((x) => x.title).join(' | ');
    assert.match(titles, /1 customer more than 60 days past due/);
    assert.match(titles, /\$600 of receivables over 90 days past due/);
    assert.match(titles, /1 supplier shipment more than 7 days late/);
    assert.match(titles, /order.* open more than 14 days without shipping/);
    assert.equal(ex.items[0].severity, 'critical', 'most severe first');
    assert.ok(ex.items.every((x) => x.link.startsWith('/')));
  } finally {
    Object.assign(THRESHOLDS, keep);
  }
});

test('company: only Valley is counted when Fulfil holds several companies', { skip }, async () => {
  const { pickCompany, resetCompanyCache } = await import('../src/finance/company.js');
  const o = await queries.overview({});
  assert.equal(o.company, 'Valley Food Storage');
  assert.deepEqual(o.company_filter, { applied: true, company_id: 1, source: 'detected' });
  assert.equal(o.receivables.open_total, 600, "the sister company's $7,000 invoice is left out");
  const s = await queries.sales({ from: FROM, to: today, group_by: 'month' });
  assert.equal(s.totals.orders_booked, 720, 'sister sale left out');
  const l = await queries.ledger({ from: FROM, to: today });
  assert.equal(l.totals_by_category.ar, 600, 'sister journal items left out');
  const an = await import('../src/finance/analysis.js');
  assert.equal((await an.cashNow(today)).total, 1000, "the sister company's overdrawn checking is not Valley's cash");
  const accts = (await import('../src/finance/ledger.js'));
  assert.equal((await accts.accountList()).filter((a) => a.code === '1100').length, 1, 'one AR account: Valley\'s');

  // VALLEY_COMPANY_ID wins over detection.
  process.env.VALLEY_COMPANY_ID = '2';
  resetCompanyCache();
  try {
    const o2 = await queries.overview({});
    assert.equal(o2.receivables.open_total, 7000);
    assert.equal(o2.company_filter.source, 'setting');
  } finally {
    delete process.env.VALLEY_COMPANY_ID;
    resetCompanyCache();
    await queries.ready();
  }
  assert.equal((await queries.overview({})).receivables.open_total, 600);

  // Detection rules.
  const list = [{ id: 1, name: '365 Holdings' }, { id: 4, name: 'Valley Food Storage, LLC' }, { id: 5, name: 'Other Foods' }];
  assert.equal(pickCompany(list, '').id, 4);
  assert.equal(pickCompany([{ id: 1, name: 'A' }, { id: 7, name: 'VFS Ops', code: 'VFS' }], '').id, 7);
  const none = pickCompany([{ id: 1, name: 'A' }, { id: 2, name: 'B' }], '');
  assert.equal(none.id, null);
  assert.match(none.note, /combine all of them/);
  assert.equal(pickCompany(list, 'abc').source, 'invalid_setting');
  assert.equal(pickCompany([{ id: 3, name: 'Only Co' }], '').id, 3);
});

test('open amounts: Fulfil amount, else unreconciled journal lines, else a 12-month estimate; older ones are unverified', { skip }, async () => {
  // T1 has a journal entry with an unreconciled receivable line (ledger basis), T2 is recent with nothing (estimate),
  // T3 is paid, T4 is 2 years old with nothing (unverified, not counted), T5 has a fully reconciled entry (paid: 0).
  await db.query(`INSERT INTO valley.invoice (id, number, type, party_id, invoice_date, state, total_amount, untaxed_amount, amount_to_pay, move_id, company_id)
    VALUES (99001, 'T1', 'out', 10, $1, 'posted', 250, 250, NULL, 99001, 1), (99002, 'T2', 'out', 10, $1, 'posted', 80, 80, NULL, NULL, 1),
           (99003, 'T3', 'out', 10, $1, 'paid', 40, 40, NULL, NULL, 1), (99004, 'T4', 'out', 10, $2, 'posted', 900, 900, NULL, NULL, 1),
           (99005, 'T5', 'out', 10, $2, 'posted', 70, 70, NULL, 99005, 1)`, [ago(10), ago(730)]);
  await db.query(`INSERT INTO valley.move_line (id, move_id, account_id, debit, credit, maturity_date, reconciliation_id) VALUES
    (99001, 99001, 200, 250, 0, $1, NULL), (99002, 99001, 200, 0, 0, $2, NULL), (99003, 99005, 200, 70, 0, $3, 5), (99004, 99001, 201, 0, 250, NULL, NULL)`, [ago(-20), ago(-50), ago(700)]);
  try {
    const v = new Map((await db.query('SELECT id, net_to_pay, to_pay_estimated, to_pay_basis, unverified_to_pay, due_date FROM valley.v_invoice WHERE id BETWEEN 99001 AND 99005')).rows.map((x) => [x.id, x]));
    assert.deepEqual([...v.values()].map((x) => [x.id, x.to_pay_basis, Number(x.net_to_pay)]).sort(),
      [[99001, 'ledger', 250], [99002, 'estimate', 80], [99003, 'closed', 0], [99004, 'unverified', 0], [99005, 'ledger', 0]]);
    assert.equal(v.get(99001).to_pay_estimated, false, 'journal lines are not an estimate');
    assert.equal(v.get(99002).to_pay_estimated, true);
    assert.equal(Number(v.get(99004).unverified_to_pay), 900);
    assert.equal(v.get(99001).due_date, ago(-20), 'earliest maturity on the invoice\'s journal entry');
    assert.equal(v.get(99002).due_date, ago(10), 'no due date and no entry: the invoice date');
    const ar = await queries.receivables({});
    assert.equal(ar.aging.total, 600 + 250 + 80, 'the 2-year-old invoice is not counted');
    assert.equal(ar.aging.d90_plus, 600, 'only the seeded 100-day-old invoice; the 2-year-old one is not counted');
    assert.equal(ar.aging.current, 250, 'T1 not yet due');
    assert.equal(ar.aging.d1_30, 80, 'T2 dated 10 days ago with no due date is 10 days late');
    assert.equal(ar.estimated, true);
    assert.match(ar.open_amount_note, /^Estimate: .*last 12 months/);
    assert.deepEqual(ar.open_amount_basis.estimate, { amount: 80, invoices: 1 });
    assert.deepEqual(ar.open_amount_basis.from_journal, { amount: 250, invoices: 1 });
    assert.equal(ar.unverified_older_balances.amount, 900);
    assert.equal(ar.unverified_older_balances.invoices, 1);
    assert.equal(ar.unverified_older_balances.oldest_invoice_date, ago(730));
    const ov = await queries.overview({});
    assert.equal(ov.receivables.estimated, true);
    assert.equal(ov.receivables.unverified_older, 900);
  } finally {
    await db.query('DELETE FROM valley.move_line WHERE id BETWEEN 99001 AND 99004');
    await db.query('DELETE FROM valley.invoice WHERE id BETWEEN 99001 AND 99005');
  }
  const ar = await queries.receivables({});
  assert.equal(ar.aging.total, 600);
  assert.equal(ar.estimated, undefined);
  assert.equal(ar.unverified_older_balances, undefined);
});

test('field checks: only a 400/404 naming the field skips it; 500s throw; nightly re-checks and refetches fields that start working', { skip }, async () => {
  const { namesField, FulfilError } = await import('../src/finance/fulfil.js');
  assert.equal(namesField('Fulfil said 400: Unknown field "balance" on account.invoice', 'balance'), true);
  assert.equal(namesField('Fulfil said 400: Unknown field "balance_x"', 'balance'), false);
  assert.equal(namesField('Fulfil said 400: bad domain', 'balance'), false);

  const c = client();
  assert.deepEqual(await c.invalidFields('account.invoice', ['number', 'nope_field']), ['nope_field']);
  fake.fail500.add('number');
  try {
    await assert.rejects(c.invalidFields('account.invoice', ['number', 'party']), (e) => e instanceof FulfilError && e.status === 500 && /while checking the field number/.test(e.message));
  } finally {
    fake.fail500.clear();
  }

  // The nightly job clears fields_checked, so the next sync re-checks every model.
  const n = await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(n.ok, true, JSON.stringify(n));
  assert.equal((await db.query("SELECT bool_or(fields_checked) AS any FROM valley.sync_state WHERE phase <> 'unavailable'")).rows[0].any, false);

  // A 500 during the re-check drops nothing: the last list stays, and the model is checked again next run.
  fake.fail500.add('accounting_date');
  try {
    const r = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
    assert.ok(r.failed.includes('invoice'), 'the invoice fetch itself still fails while Fulfil errors');
    const st = (await db.query("SELECT invalid_fields, fields_checked, phase FROM valley.sync_state WHERE model = 'invoice'")).rows[0];
    assert.deepEqual(st.invalid_fields, ['due_date', 'amount_to_pay_today', 'balance', 'residual', 'untaxed_amount_to_pay', 'payment_term_date']);
    assert.equal(st.fields_checked, false);
    assert.equal(st.phase, 'incremental');
  } finally {
    fake.fail500.clear();
  }
  const ok = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'invoice'")).rows[0].phase, 'incremental', 'nothing new, no refetch');

  // A field that starts working is picked up on the next re-check and every invoice is fetched again with it.
  fake.define('account.invoice', [...INVOICE_FIELDS, 'payment_term_date']);
  fake.put('account.invoice', { id: 5000, payment_term_date: ago(70) });
  await db.query("UPDATE valley.sync_state SET fields_checked = false WHERE model = 'invoice'");
  const again = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(again.ok, true, JSON.stringify(again));
  const st = (await db.query("SELECT invalid_fields, phase FROM valley.sync_state WHERE model = 'invoice'")).rows[0];
  assert.deepEqual(st.invalid_fields, ['due_date', 'amount_to_pay_today', 'balance', 'residual', 'untaxed_amount_to_pay']);
  assert.equal(st.phase, 'incremental', 'refetched and back to incremental');
  assert.equal((await db.query('SELECT payment_term_date FROM valley.invoice WHERE id = 5000')).rows[0].payment_term_date, ago(70));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM valley.invoice')).rows[0].n, 4, 'same invoices, none lost');

  // Rows synced before fields were tracked (an existing install) are fetched again once, so new columns fill in.
  await db.query("UPDATE valley.sale SET company_id = NULL WHERE id = 1000");
  await db.query("UPDATE valley.sync_state SET fields_checked = false, fields_synced = NULL WHERE model = 'sale'");
  const once = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(once.ok, true, JSON.stringify(once));
  assert.equal((await db.query('SELECT company_id FROM valley.sale WHERE id = 1000')).rows[0].company_id, 1);
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'sale'")).rows[0].phase, 'incremental');
});

test('live 400s: Fulfil\'s terse "Fulfil said 400: <field>" skips the field and the sync carries on in the same run', { skip }, async () => {
  const { namesField, FulfilError } = await import('../src/finance/fulfil.js');
  assert.equal(namesField('Fulfil said 400: amount_to_pay_today', 'amount_to_pay_today'), true);
  assert.equal(namesField('Fulfil said 400: company', 'company'), true);
  assert.equal(namesField('Fulfil said 400: company', 'company_id'), false);
  assert.equal(namesField('Fulfil said 400: amount_to_pay_today', 'amount_to_pay'), false, 'a longer field name is not this one');

  // The exact message the client builds from Fulfil's answer.
  fake.failOnPage.add('accounting_date');
  try {
    await assert.rejects(client().searchRead('account.invoice', { fields: ['id', 'accounting_date'], limit: 10 }),
      (e) => e instanceof FulfilError && e.status === 400 && e.message === 'Fulfil said 400: accounting_date');

    // Like live: the field list was checked earlier, so nothing is re-probed, and the page fetch itself gets the 400.
    await db.query("UPDATE valley.sync_state SET fields_checked = true WHERE model = 'invoice'");
    fake.put('account.invoice', { id: 5002, untaxed_amount: '310.00', total_amount: '310.00', amount_to_pay: '310.00' });
    const r = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(!r.failed.includes('invoice'));
    const st = (await db.query("SELECT invalid_fields, phase FROM valley.sync_state WHERE model = 'invoice'")).rows[0];
    assert.ok(st.invalid_fields.includes('accounting_date'), 'added to invalid_fields');
    assert.equal(st.phase, 'incremental');
    assert.equal(Number((await db.query('SELECT total_amount FROM valley.invoice WHERE id = 5002')).rows[0].total_amount), 310, 'the edit synced in the same run');
  } finally {
    fake.failOnPage.clear();
  }
  // A changed field list (a new code version) is re-checked on the next run, without waiting for the nightly job.
  const changed = { ...(await db.query("SELECT * FROM valley.sync_state WHERE model = 'invoice'")).rows[0] };
  assert.equal(sync.fieldsChanged({ cols: [{ field: 'number' }, { field: 'brand_new' }] }, changed), true);
  await db.query("UPDATE valley.sync_state SET fields_checked = false WHERE model = 'invoice'");
  const back = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(back.ok, true, JSON.stringify(back));
  const st = (await db.query("SELECT invalid_fields, phase FROM valley.sync_state WHERE model = 'invoice'")).rows[0];
  assert.ok(!st.invalid_fields.includes('accounting_date'), 'works again once Fulfil answers');
  assert.equal(st.phase, 'incremental');
  fake.put('account.invoice', { id: 5002, untaxed_amount: '300.00', total_amount: '300.00', amount_to_pay: '300.00' });
  assert.equal((await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 })).ok, true);
});

test('history reload: the admin button resets every model and runs a sync straight away; admins with finance only', { skip }, async () => {
  const A = new Client();
  await A.login('boss');
  const P = new Client();
  await P.login('plain');
  assert.equal((await P.req('POST', '/api/admin/valley/resync')).status, 403);
  const before = (await db.query('SELECT count(*)::int AS n FROM valley.invoice')).rows[0].n;
  const r = await A.req('POST', '/api/admin/valley/resync');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.reset > 5, 'every model reset');
  assert.equal(r.data.ok, true, JSON.stringify(r.data));
  const st = (await db.query("SELECT model, phase, fields_checked FROM valley.sync_state WHERE phase NOT IN ('incremental', 'unavailable')")).rows;
  assert.deepEqual(st, [], 'whole history fetched again and back to incremental');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM valley.invoice')).rows[0].n, before, 'nothing lost or duplicated');
});

test('company resolution: existing rows get a company from the chart, their entry or lines; unmatched rows are left out', { skip }, async () => {
  const company = await import('../src/finance/company.js');
  const { deriveAccountCompanies, accountIdRanges, companyMeta, resetCompanyCache, valleyCompany } = company;
  assert.deepEqual(accountIdRanges('1677-1953, 2001'), [[1677, 1953], [2001, 2001]]);
  const chart = [
    { id: 1, parent_id: null, name: 'Valley chart' }, { id: 2, parent_id: 1, name: 'VFS Checking' }, { id: 3, parent_id: 1, name: 'Sales' },
    { id: 10, parent_id: null, name: 'Sister chart' }, { id: 11, parent_id: 10, name: 'Sales', company_id: 2 }, { id: 12, parent_id: 10, name: 'Checking' },
    { id: 20, parent_id: null, name: 'Loose' }, { id: 1824, parent_id: null, name: 'Revenue' },
  ];
  assert.deepEqual([...deriveAccountCompanies(chart, 4, accountIdRanges('1677-1953')).entries()],
    [[1, 4], [2, 4], [3, 4], [10, 2], [11, 2], [12, 2], [20, null], [1824, 4]], 'VFS-named chart → Valley; a chart naming one company → that company; listed ids → Valley');
  assert.equal(deriveAccountCompanies([{ id: 5, name: 'Checking' }], 4, []).get(5), null);

  // Existing rows with no company: a VFS account, an entry on it whose invoice is linked only by the entry's origin,
  // and an invoice nothing can place.
  await db.query("INSERT INTO valley.account (id, code, name, kind, company_id) VALUES (99100, '1015', 'VFS Petty Cash', 'other', NULL)");
  await db.query(`INSERT INTO valley.move (id, number, date, state, origin, company_id) VALUES (99100, 'M99100', $1, 'posted', 'account.invoice,99100', NULL)`, [ago(5)]);
  await db.query('INSERT INTO valley.move_line (id, move_id, account_id, debit, credit) VALUES (99100, 99100, 99100, 55, 0), (99101, 99100, 202, 0, 55)');
  await db.query(`INSERT INTO valley.invoice (id, number, type, party_id, invoice_date, state, total_amount, untaxed_amount, amount_to_pay, company_id)
    VALUES (99100, 'U1', 'in', 12, $1, 'posted', 55, 55, 55, NULL), (99101, 'U2', 'in', 12, $1, 'posted', 999, 999, 999, NULL)`, [ago(5)]);
  try {
    const inView = async () => (await db.query('SELECT id FROM valley.v_invoice WHERE id IN (99100, 99101) ORDER BY id')).rows.map((x) => x.id);
    assert.deepEqual(await inView(), [], 'rows with no company are excluded while the filter is on');
    // What a deploy does: the settings signature no longer matches, so the first call works out every row's company.
    await db.query("UPDATE valley.scope SET resolved_sig = 'old'");
    resetCompanyCache();
    const c = await valleyCompany();
    assert.equal(c.id, 1);
    assert.deepEqual(c.unresolved, { invoices: 1 });
    assert.deepEqual(await inView(), [99100], 'placed through its journal entry; the other stays out');
    assert.equal((await db.query('SELECT company_resolved FROM valley.account WHERE id = 99100')).rows[0].company_resolved, 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM valley.v_move_line WHERE move_id = 99100')).rows[0].n, 2);
    const meta = companyMeta(c);
    assert.deepEqual(meta.company_filter.unresolved, { invoices: 1 });
    assert.match(meta.company_note, /1 invoices couldn't be matched to a Fulfil company yet, so they are left out/);
    const ap = await queries.payables({});
    assert.equal(ap.aging.total, 300 + 55);
    assert.deepEqual(ap.company_filter.unresolved, { invoices: 1 });
  } finally {
    await db.query('DELETE FROM valley.move_line WHERE id IN (99100, 99101)');
    await db.query('DELETE FROM valley.move WHERE id = 99100');
    await db.query('DELETE FROM valley.invoice WHERE id IN (99100, 99101)');
    await db.query('DELETE FROM valley.account WHERE id = 99100');
    await db.query("UPDATE valley.scope SET resolved_sig = 'old'");
    resetCompanyCache();
  }
  assert.deepEqual((await valleyCompany()).unresolved, {});
  assert.equal((await queries.payables({})).company_filter.unresolved, undefined);
});

test('nightly: open invoices are read again so a stale state is corrected; a big inventory gap is flagged', { skip }, async () => {
  // Fulfil says 5001 is paid (and it hasn't been edited since), but the local copy went stale.
  await db.query("UPDATE valley.invoice SET state = 'posted', amount_to_pay = 50 WHERE id = 5001");
  const n = await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(n.ok, true, JSON.stringify(n));
  const stats = (await db.query('SELECT stats FROM valley.sync_run WHERE id = $1', [n.run])).rows[0].stats;
  assert.ok(stats.open_invoices.rows >= 1, JSON.stringify(stats));
  assert.equal((await db.query('SELECT state FROM valley.invoice WHERE id = 5001')).rows[0].state, 'paid');

  const { inventoryGap, statements } = await import('../src/finance/analysis.js');
  const g = inventoryGap(189000, 13600000, '2026-12-03');
  assert.equal(g.difference, 13411000);
  assert.match(g.note, /^Check the inventory accounts: the ledger shows \$13,600,000 .* \$189,000/);
  assert.equal(inventoryGap(200, -200, '2026-12-03'), null, 'small gaps are normal');
  assert.equal(inventoryGap(100000, 110000, '2026-12-03'), null);

  assert.equal((await statements({})).balance_sheet.inventory_flag, undefined);
  // Fulfil's balance for the inventory account says $1M; stock on hand at cost is $200.
  await db.query('UPDATE valley.account_balance SET balance = balance + 1000000 WHERE account_id = 206');
  try {
    const st = await statements({});
    assert.ok(st.balance_sheet.inventory_flag, JSON.stringify(st.balance_sheet));
    assert.match(st.warnings[0], /Check the inventory accounts/);
    const row = st.reconciliation.find((x) => x.check.startsWith('Inventory'));
    assert.equal(row.flagged, true);
    assert.equal(row.ok, false);
  } finally {
    await db.query('UPDATE valley.account_balance SET balance = balance - 1000000 WHERE account_id = 206');
  }
  assert.equal((await statements({})).warnings, undefined);
});

test('balance sheet: prior years\' profit not closed in Fulfil is its own equity line, so the sheet balances', { skip }, async () => {
  const { closeBalanceSheet } = await import('../src/finance/ledger.js');
  // Valley, live: P&L 2022-2025 never closed = 347,987.89 + 856,257.21 + 3,009,747.00 + 831,117.61.
  const unclosed = 347987.89 + 856257.21 + 3009747.00 + 831117.61;
  const live = { cash: 250000, ar: 1200000, inventory: 5000000, asset: 800000, ap: 400000, liability: 300000, equity: 100000, current_year_earnings: 1404890.29 };
  const c = closeBalanceSheet(live);
  assert.equal(c.prior_year_earnings_unclosed, Math.round(unclosed * 100) / 100);
  assert.equal(c.prior_year_earnings_unclosed, 5045109.71);
  assert.equal(c.total_assets, c.total_liabilities + c.total_equity);
  // Books closed: the profit sits in equity, the line is 0.
  const closed = closeBalanceSheet({ ...live, equity: live.equity + 5045109.71 });
  assert.equal(closed.prior_year_earnings_unclosed, 0);
  assert.equal(closed.total_assets, closed.total_liabilities + closed.total_equity);

  const { statements } = await import('../src/finance/analysis.js');
  await db.query(`INSERT INTO valley.fiscalyear (id, name, start_date, end_date, state, company_id) VALUES
    (99022, '2022', '2022-01-01', '2022-12-31', 'open', 1), (99023, '2023', '2023-01-01', '2023-12-31', 'open', 1),
    (99024, '2024', '2024-01-01', '2024-12-31', 'open', 1), (99025, '2025', '2025-01-01', '2025-12-31', 'open', 1),
    (99026, 'Sister 2025', '2025-01-01', '2025-12-31', 'open', 2)`);
  try {
    const st = await statements({});
    const bs = st.balance_sheet;
    assert.equal(bs.prior_year_earnings_unclosed, -300);
    assert.equal(bs.balances, true);
    assert.equal(bs.total_assets, bs.total_liabilities_and_equity);
    assert.deepEqual(bs.unclosed_years, ['2022', '2023', '2024', '2025'], 'Valley\'s own years only');
    assert.match(bs.unclosed_note, /fiscal years 2022 to 2025 haven't been closed in Fulfil.*accountant should close them/);
    assert.ok(st.notes.includes(bs.unclosed_note));
    assert.ok(!JSON.stringify(st).match(/doesn't balance|does not balance/), 'no imbalance warning when the line explains the gap');
    // The books closed in Fulfil (here: the missing 300 posted): the line is 0 and the note goes.
    await db.query("UPDATE valley.account_balance SET balance = balance + 300 WHERE account_id = 203 AND as_of = (SELECT max(as_of) FROM valley.account_balance)");
    const ok = (await statements({})).balance_sheet;
    assert.equal(ok.prior_year_earnings_unclosed, 0);
    assert.equal(ok.unclosed_note, undefined);
    assert.equal(ok.total_assets, ok.total_liabilities_and_equity);
  } finally {
    await db.query("UPDATE valley.account_balance SET balance = balance - 300 WHERE account_id = 203 AND as_of = (SELECT max(as_of) FROM valley.account_balance)").catch(() => {});
    await db.query('DELETE FROM valley.fiscalyear WHERE id BETWEEN 99022 AND 99026');
  }
});

test('month-end balances roll back from today\'s Fulfil balances with the synced journal items; before the history: no data', { skip }, async () => {
  const { categoryBalances, monthEndSeries, historyStart } = await import('../src/finance/ledger.js');
  assert.equal(historyStart(), ago(151));
  // Checking: 1,000 today (Fulfil), from one entry 140 days ago.
  assert.equal((await categoryBalances(ago(145))).by_category.cash || 0, 0);
  assert.equal((await categoryBalances(ago(130))).by_category.cash, 1000);
  assert.equal((await categoryBalances(today)).by_category.cash, 1000);
  assert.equal((await categoryBalances(ago(160))).no_data, true);
  // A dated balance read from Fulfil (like the old "opening" read, which was really today's balance) is not trusted.
  await db.query(`INSERT INTO valley.account_balance (account_id, as_of, debit, credit, balance, synced_at) VALUES (203, $1, 1000, 0, 1000, now() - interval '1 day')`, [historyStart()]);
  // An entry posted after today's read (not in Fulfil's balance yet) still counts.
  await db.query(`INSERT INTO valley.move (id, number, date, state, company_id) VALUES (99300, 'M99300', $1, 'posted', 1)`, [ago(130)]);
  await db.query('INSERT INTO valley.move_line (id, move_id, account_id, debit, credit) VALUES (99300, 99300, 203, 50, 0), (99301, 99300, 204, 0, 50)');
  try {
    const s2 = await monthEndSeries(['cash'], [{ month: 'a', end: ago(160) }, { month: 'b', end: ago(145) }, { month: 'c', end: ago(135) }, { month: 'd', end: ago(120) }, { month: 'e', end: today }]);
    assert.deepEqual(s2.map((x) => x.cash), [null, 0, 1000, 1050, 1050]);
    assert.equal(s2[0].no_data, true);
    const A = new Client();
    await A.login('boss');
    const { cash: cashPage } = await import('../src/finance/analysis.js');
    const cash = await cashPage({ from: ago(200), to: today }); // the pages clamp to the history; the tools may not
    assert.equal(cash.period.opening, null, 'no cash balance before the synced history');
    assert.match(cash.period.opening_note, /No balance before/);
    assert.ok(cash.month_end.filter((m) => m.no_data).every((m) => m.cash === null) && cash.month_end.some((m) => m.no_data));
    assert.equal(cash.cash_note, 'Bank activity not available from Fulfil, so balance may be stale.');
    assert.equal((await A.req('GET', '/api/valley/cash')).data.cash_note, cash.cash_note);
    const ov = (await A.req('GET', '/api/valley/overview')).data;
    assert.equal(ov.headline.inventory.scope, 'All companies in Fulfil (not Valley-only)');
    assert.equal(ov.cash_note, 'Bank activity not available from Fulfil, so balance may be stale.');
    assert.equal((await A.req('GET', '/api/valley/inventory')).data.stock_scope, 'All companies in Fulfil (not Valley-only)');
  } finally {
    await db.query('DELETE FROM valley.move_line WHERE id IN (99300, 99301)');
    await db.query('DELETE FROM valley.move WHERE id = 99300');
    await db.query('DELETE FROM valley.account_balance WHERE as_of = $1', [historyStart()]);
  }
});

test('periods: every page follows the selected range, and different ranges give different totals', { skip }, async () => {
  const A = new Client();
  await A.login('boss');
  const get = async (section, qs) => {
    const r = await A.req('GET', `/api/valley/${section}?${qs}`);
    assert.equal(r.status, 200, `${section}?${qs}: ${JSON.stringify(r.data).slice(0, 300)}`);
    return r.data;
  };
  const RANGES = [`from=${FROM}&to=${today}`, `from=${ago(95)}&to=${today}`, `from=${ago(10)}&to=${today}`];
  const ov = await Promise.all(RANGES.map((q) => get('overview', q)));
  assert.deepEqual(ov.map((d) => d.headline.this_period.invoiced_revenue), [550, -50, 0], 'invoice ago 100 days, credit note ago 90');
  assert.deepEqual(ov.map((d) => d.headline.this_period.orders_booked), [720, 120, 120]);
  assert.deepEqual(ov.map((d) => d.headline.this_period.purchases_ordered), [300, 300, 0]);
  assert.deepEqual(ov.map((d) => d.period_ledger.revenue), [600, 0, 0]);
  assert.equal(ov[1].headline.prior_period.to, ago(96), 'compared with the equal-length period just before');
  assert.equal(ov[0].headline.prior_period.complete, false, 'that period is before the synced history');
  assert.deepEqual(queries.priorPeriod('2026-12-01', '2026-12-04'), { from: '2026-11-01', to: '2026-11-04', complete: '2026-11-01' >= FROM });
  assert.deepEqual(queries.priorPeriod('2026-10-01', '2026-12-31').to, '2026-09-30');
  assert.deepEqual(queries.priorPeriod('2026-12-01', '2026-12-31').from, '2026-11-01');
  assert.deepEqual(queries.priorPeriod('2027-03-01', '2027-03-31').to, '2027-02-28');
  assert.equal(ov[0].headline.receivables.as_of, today, 'open receivables are labelled as of today');

  const ar = await Promise.all(RANGES.map((q) => get('receivables', q)));
  assert.deepEqual(ar.map((d) => d.period.invoiced), [600, 0, 0]);
  assert.deepEqual(ar.map((d) => d.period.credited), [50, 50, 0]);
  assert.deepEqual(ar.map((d) => d.period.still_open), [600, 0, 0]);
  assert.ok(ar.every((d) => d.aging.total === 600), 'aging is as of today whatever the period');

  const cash = await Promise.all(RANGES.map((q) => get('cash', q)));
  assert.deepEqual(cash.map((d) => d.period.cash_in), [1000, 0, 0]);
  assert.ok(cash[0].weekly_movement.length > cash[1].weekly_movement.length && cash[1].weekly_movement.length > cash[2].weekly_movement.length, 'weekly movement spans the period');
  assert.match(cash[0].journal_note, /not in it/);

  const pur = await Promise.all(RANGES.map((q) => get('purchasing', q)));
  assert.deepEqual(pur.map((d) => d.period.ordered_untaxed), [300, 300, 0]);
  assert.deepEqual(pur.map((d) => d.period.billed_total), [300, 300, 300]);

  const led = await Promise.all([`from=${FROM}&to=${today}`, `from=${FROM}&to=${ago(120)}`].map((q) => get('ledger', q)));
  assert.deepEqual(led.map((d) => d.balance_sheet.as_of), [today, ago(120)], 'the balance sheet is as of the period end');
  assert.deepEqual(led.map((d) => d.income_statement.total.revenue), [600, 0]);
  assert.equal(led[0].balance_sheet.current_year_earnings, 400, 'revenue 600 less COGS 200 this fiscal year');
  const bs0 = led[0].balance_sheet;
  assert.equal(bs0.prior_year_earnings_unclosed, -300, 'the fake\'s AP balance has no offsetting entry');
  assert.equal(bs0.total_equity, bs0.equity + 400 - 300);
  assert.equal(bs0.total_assets, bs0.total_liabilities_and_equity, 'the balance sheet balances');

  // Presets are worked out on the server.
  const mtd = await get('sales', 'period=mtd');
  assert.equal(mtd.from, `${today.slice(0, 7)}-01`);
  assert.equal((await get('sales', 'period=all')).from, FROM, 'all history starts at the synced history');
  assert.equal((await get('sales', `from=2000-01-01&to=${today}`)).from, FROM, 'never before the synced history');
  const totals = await Promise.all(['period=mtd', 'period=3m', 'period=all'].map(async (q) => (await get('sales', q)).totals.orders_booked));
  assert.equal(totals[2], 720);
  assert.ok(totals[0] <= totals[1] && totals[1] <= totals[2]);
});

test('Valley pages and My dashboard: finance people only, agents use MCP', { skip }, async () => {
  const A = new Client();
  await A.login('boss');
  for (const section of ['overview', 'receivables', 'sales', 'margin', 'payables', 'cash', 'inventory', 'purchasing', 'budget', 'ledger']) {
    const r = await A.req('GET', `/api/valley/${section}?from=${FROM}&to=${today}`);
    assert.equal(r.status, 200, `${section}: ${JSON.stringify(r.data).slice(0, 300)}`);
    assert.equal(r.data.section, section);
    assert.equal(r.data.from, FROM);
  }
  const ov = (await A.req('GET', '/api/valley/overview')).data;
  assert.equal(ov.cash_today, 1000);
  assert.ok(ov.monthly_sales.length >= 2 && ov.balances.length >= 2);
  assert.ok(Array.isArray(ov.exceptions.items));
  assert.equal((await A.req('GET', '/api/valley/nope')).status, 404);
  assert.equal((await A.req('GET', '/api/valley/sales?from=2026-13-99')).status, 400);
  assert.equal((await A.req('GET', '/api/valley/cash?other_weekly=-5')).status, 400);

  const P = new Client();
  await P.login('plain');
  assert.equal((await P.req('GET', '/api/valley/overview')).status, 403);
  assert.equal((await new Client().req('GET', '/api/valley/overview')).status, 401);
  const V = new Client();
  await V.login('valley-agent');
  assert.equal((await V.req('GET', '/api/valley/overview')).status, 403, 'agent accounts get the MCP tools, not the pages');
  assert.equal((await V.req('GET', '/api/my')).status, 403);

  // Steve-style account: finance permission and key accounts; Valley figures appear only for a matching customer.
  await accounts.createUser({ username: 'stevelike', name: 'Steve Like', password: PW, finance: true });
  await accounts.updateProfile('stevelike', (c) => ({ ...c, settings: { ...c.settings, key_accounts: ["Nathan's", 'Smithfield', 'Monogram', 'Fillo Factory'] } }));
  const S = new Client();
  await S.login('stevelike');
  const my = (await S.req('GET', '/api/my')).data;
  assert.deepEqual(my.key_accounts.map((x) => x.name), ["Nathan's", 'Smithfield', 'Monogram', 'Fillo Factory']);
  assert.equal(my.finance, true);
  assert.equal(my.valley.headline.cash_today, 1000);
  assert.equal(my.valley.key_account_matches.Smithfield.valley_name, 'Smithfield Provisions');
  assert.equal(my.valley.key_account_matches["Nathan's"], undefined);
  assert.equal(my.valley.cash_outlook.weeks.length, 13);
  const pm = (await P.req('GET', '/api/my')).data;
  assert.equal(pm.finance, false);
  assert.equal(pm.valley, undefined, 'no Valley figures without the permission');

  // Account mapping: admin only; the mapping changes the statements.
  assert.equal((await S.req('GET', '/api/admin/valley/accounts')).status, 403);
  const accts = (await A.req('GET', '/api/admin/valley/accounts')).data.accounts;
  const owner = accts.find((x) => x.code === '3000');
  assert.equal(owner.category, 'equity');
  assert.equal(owner.guessed, true);
  assert.equal((await A.req('PUT', `/api/admin/valley/accounts/${owner.id}`, { body: { category: 'bogus' } })).status, 400);
  assert.equal((await A.req('PUT', '/api/admin/valley/accounts/999999', { body: { category: 'cash' } })).status, 404);
  assert.equal((await A.req('PUT', `/api/admin/valley/accounts/${owner.id}`, { body: { category: 'cash' } })).status, 200);
  assert.equal((await A.req('GET', '/api/valley/overview')).data.cash_today, 0, 'checking + contributions now net to zero');
  await A.req('PUT', `/api/admin/valley/accounts/${owner.id}`, { body: { category: 'auto' } });
  assert.equal((await A.req('GET', '/api/admin/valley/accounts')).data.accounts.find((x) => x.code === '3000').guessed, true);

  // Guessed categories label the ledger-based figures as estimates, on pages, My and MCP, until confirmed.
  const LABEL = 'Estimate - account mapping not confirmed';
  let am = (await A.req('GET', '/api/valley/cash')).data.account_mapping;
  assert.equal(am.estimate, true);
  assert.equal(am.label, LABEL);
  assert.ok(am.guessed_accounts > 0 && am.guessed_categories.includes('cash'));
  assert.equal((await S.req('GET', '/api/my')).data.valley.account_mapping.label, LABEL);
  const all = (await A.req('GET', '/api/admin/valley/accounts')).data.accounts.filter((x) => x.guessed);
  for (const x of all) await A.req('PUT', `/api/admin/valley/accounts/${x.id}`, { body: { category: x.category } });
  am = (await A.req('GET', '/api/valley/ledger')).data.account_mapping;
  assert.deepEqual(am, { confirmed: true, estimate: false, guessed_accounts: 0 });
  for (const x of all) await A.req('PUT', `/api/admin/valley/accounts/${x.id}`, { body: { category: 'auto' } });
  assert.equal((await A.req('GET', '/api/valley/overview')).data.account_mapping.estimate, true);

  // The new MCP tools answer for a finance account.
  const tok = (await V.req('POST', '/api/mcp-tokens', { body: { name: 'Valley Agent 2' } })).data.token;
  for (const name of ['valley_margin', 'valley_cash_forecast', 'valley_budget', 'valley_statements', 'valley_needs_attention']) {
    const r = await callTool(tok, name, {});
    assert.equal(r.error, null, `${name}: ${r.error}`);
  }
});

test('inventory: company-wide stock repeated per warehouse is counted once; real per-warehouse stock adds up', { skip }, async () => {
  fake.put('stock.location', { id: 7, name: 'Overflow Warehouse', type: 'warehouse', active: true, create_date: Date.now() });
  fake.put('stock.location', { id: 8, name: 'Third Warehouse', type: 'warehouse', active: true, create_date: Date.now() });
  fake.stock.set('7:101', 4); // 4 × $15 = $60 at warehouse 7; warehouse 5 holds 10 × $20 = $200
  await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 }); // picks up the new locations
  try {
    // Fulfil ignoring the location filter: every warehouse reports the same company-wide $260.
    fake.ignoreLocations = true;
    assert.equal((await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 })).ok, true);
    const raw = (await db.query(`SELECT count(DISTINCT location_id)::int AS n, sum(value) AS v FROM valley.inventory_snapshot WHERE as_of = $1`, [today])).rows[0];
    assert.equal(raw.n, 3);
    assert.equal(Number(raw.v), 780, 'raw rows repeat the company stock per warehouse');
    let i = await queries.inventory({});
    assert.equal(i.total_value, 260);
    assert.equal(i.per_warehouse.per_warehouse_available, false);
    assert.match(i.per_warehouse.note, /not available/);
    assert.deepEqual(i.by_warehouse, []);
    assert.equal(i.top_products_by_value.find((p) => p.sku === 'VFS-72HR').on_hand, 10);
    assert.equal((await queries.inventory({ location_id: 7 })).total_value, 260, 'location filter falls back to the company total');
    assert.equal((await queries.overview({})).inventory.value, 260);
    const analysis = await import('../src/finance/analysis.js');
    const d = await analysis.inventoryDetail({});
    assert.equal(d.value, 260);
    assert.equal(d.snapshot_trend.at(-1).value, 260);

    // Real per-warehouse stock: the breakdown shows and the company total is the sum of warehouses.
    fake.ignoreLocations = false;
    assert.equal((await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 })).ok, true);
    i = await queries.inventory({});
    assert.equal(i.total_value, 260);
    assert.equal(i.per_warehouse.per_warehouse_available, true);
    assert.deepEqual(i.by_warehouse.map((w) => [w.warehouse, w.value]), [['Main Warehouse', 200], ['Overflow Warehouse', 60]]);
    assert.equal((await queries.inventory({ location_id: 7 })).total_value, 60);
  } finally {
    fake.ignoreLocations = false;
    fake.stock.delete('7:101');
    fake.put('stock.location', { id: 7, name: 'Overflow Warehouse', type: 'warehouse', active: false });
    fake.put('stock.location', { id: 8, name: 'Third Warehouse', type: 'warehouse', active: false });
    await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
    await db.query('DELETE FROM valley.inventory_snapshot WHERE location_id IN (7, 8)');
  }
});

test('cron endpoints need the secret and return no figures', { skip }, async () => {
  const c = new Client();
  assert.equal((await c.req('GET', '/api/cron/fulfil-sync')).status, 401);
  assert.equal((await c.req('GET', '/api/cron/fulfil-sync', { bearer: 'wrong-secret-wrong-secret' })).status, 401);
  // The cron route builds its own client from the environment, which points at the fake.
  const r = await c.req('GET', '/api/cron/fulfil-sync', { bearer: process.env.CRON_SECRET });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
  assert.deepEqual(Object.keys(r.data).sort(), ['ok', 'run']);
});

test('models Fulfil won\'t serve: not available, not retried every run, checked once a day, not a failure', { skip }, async () => {
  const { modelRefused } = sync;
  const { FulfilError } = await import('../src/finance/fulfil.js');
  assert.equal(modelRefused(new FulfilError(404, 'Fulfil said 404: Model account.journal not found', 'account.journal')), true);
  assert.equal(modelRefused(new FulfilError(400, 'Fulfil said 400: search_read not allowed', 'account.payment')), true);
  assert.equal(modelRefused(new FulfilError(403, 'Fulfil said 403', 'account.payment')), true);
  assert.equal(modelRefused(new FulfilError(500, 'Fulfil said 500', 'account.payment')), false);
  assert.equal(modelRefused(new FulfilError(429, 'Fulfil said 429', 'account.payment')), false);

  // The fake has no account.payment or account.statement(.line) (like live, where account.journal is missing too).
  const st = new Map((await db.query("SELECT model, phase, last_error FROM valley.sync_state")).rows.map((x) => [x.model, x]));
  for (const m of ['payment', 'statement', 'statement_line']) {
    assert.equal(st.get(m).phase, 'unavailable', m);
    assert.match(st.get(m).last_error, /^Not available from Fulfil/);
  }
  const before = fake.state.requests.length;
  const r = await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const asked = fake.state.requests.slice(before).map((x) => x.model);
  assert.ok(!asked.some((m) => ['account.payment', 'account.statement', 'account.statement.line'].includes(m)), 'not retried on a normal run');
  await sync.requestHistoryReload();
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'statement'")).rows[0].phase, 'unavailable', 'a history reload leaves them alone');
  assert.equal((await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 })).ok, true);
  const ds = await queries.dataStatus();
  const j = ds.models.find((m) => m.model === 'statement');
  assert.equal(j.has_error, false);
  assert.equal(j.available, false);

  // Nightly: one call each; a model that becomes readable goes back to a normal sync.
  const b2 = fake.state.requests.length;
  fake.define('account.statement', ['name', 'journal', 'date', 'start_balance', 'end_balance', 'state']);
  const n = await sync.runNightly({ fulfil: client(), deadline: Date.now() + 60e3 });
  assert.equal(n.ok, true, JSON.stringify(n));
  const calls = fake.state.requests.slice(b2).filter((x) => x.model === 'account.payment').length;
  assert.equal(calls, 1, 'checked once');
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'payment'")).rows[0].phase, 'unavailable');
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'statement'")).rows[0].phase, 'backfill');
  assert.equal((await sync.runSync({ fulfil: client(), deadline: Date.now() + 60e3 })).ok, true);
  assert.equal((await db.query("SELECT phase FROM valley.sync_state WHERE model = 'statement'")).rows[0].phase, 'incremental');
});

test('nothing printed contains record contents', { skip }, async () => {
  const all = logs.join('\n');
  for (const s of ['Smithfield', 'Jane Prepper', 'Bulk Grain', 'PO-SMITH', '600.00']) assert.ok(!all.includes(s), `log leaked ${s}`);
});
