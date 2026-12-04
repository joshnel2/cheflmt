// A small stand-in for Fulfil's REST API, for tests: search_read / search_count over in-memory records, with Tryton's
// JSON encoding (dates, datetimes, Decimals), domain filtering (AND/OR, dotted parent fields), unknown-field and
// unknown-model errors, an optional 429, and either auth header.
import http from 'node:http';

const PARENT = {
  'sale.line': { sale: 'sale.sale' },
  'purchase.line': { purchase: 'purchase.purchase' },
  'account.invoice.line': { invoice: 'account.invoice' },
  'account.move.line': { move: 'account.move' },
};

export function encodeOut(model, rec, fields, money, dates, datetimes) {
  const out = { id: rec.id };
  for (const f of fields) {
    const v = rec[f];
    if (v === undefined || v === null) out[f] = null;
    else if (datetimes.has(f)) out[f] = { __class__: 'datetime', iso_string: new Date(v).toISOString().slice(0, 19) };
    else if (dates.has(f)) out[f] = { __class__: 'date', iso_string: v };
    else if (money.has(f)) out[f] = { __class__: 'Decimal', decimal: String(v) };
    else out[f] = v;
  }
  return out;
}

function decodeIn(v) {
  if (Array.isArray(v)) return v.map(decodeIn);
  if (v && typeof v === 'object' && v.__class__) {
    if (v.__class__ === 'date') return v.iso_string;
    if (v.__class__ === 'datetime') return new Date(`${v.iso_string}Z`).getTime();
  }
  return v;
}

export function createFakeFulfil({ key = 'test-key', auth = 'x-api-key' } = {}) {
  const db = new Map();     // model -> Map(id -> record)
  const fields = new Map(); // model -> Set(field names this "instance" has)
  const state = { calls: 0, fail429: 0, requests: [] };
  const MONEY = new Set(['untaxed_amount', 'tax_amount', 'total_amount', 'amount_to_pay', 'amount_to_pay_today', 'amount', 'unit_price', 'quantity', 'cost_price', 'list_price', 'debit', 'credit', 'balance', 'start_balance', 'end_balance']);
  const DATES = new Set(['sale_date', 'purchase_date', 'invoice_date', 'accounting_date', 'due_date', 'planned_date', 'effective_date', 'date', 'maturity_date', 'start_date', 'end_date', 'delivery_date', 'payment_term_date']);
  const DATETIMES = new Set(['create_date', 'write_date']);

  const api = {
    state,
    define(model, names) { fields.set(model, new Set(['id', 'create_date', 'write_date', ...names])); if (!db.has(model)) db.set(model, new Map()); },
    put(model, rec) {
      const now = Date.now();
      const cur = db.get(model).get(rec.id);
      db.get(model).set(rec.id, { create_date: cur?.create_date ?? now - 400 * 86400e3, write_date: cur ? now : null, ...cur, ...rec, ...(cur ? { write_date: now } : {}) });
    },
    remove(model, id) { db.get(model).delete(id); },
    stock: new Map(), // `${location}:${product}` -> qty
    fail500: new Set(), // fields that make search_read answer 500 (a Fulfil-side error, not an unknown field)
    // fields that read fine for a single record but fail on a full page with Fulfil's terse 400 (the body is just the
    // field name), as live Fulfil does for some computed fields
    failOnPage: new Set(),
    ignoreLocations: false,
  };

  function value(model, rec, field) {
    if (!field.includes('.')) return rec[field];
    const [head, ...rest] = field.split('.');
    const parentModel = PARENT[model]?.[head];
    const parent = parentModel && db.get(parentModel).get(rec[head]);
    return parent ? value(parentModel, parent, rest.join('.')) : undefined;
  }

  function match(model, rec, dom) {
    if (!Array.isArray(dom) || !dom.length) return true;
    if (typeof dom[0] === 'string' && dom.length === 3 && !['OR', 'AND'].includes(dom[0])) {
      const [f, op, raw] = dom;
      const known = fields.get(model);
      if (!f.includes('.') && !known.has(f)) throw Object.assign(new Error(`Unknown field ${f} in domain`), { status: 400 });
      const v = value(model, rec, f);
      const x = decodeIn(raw);
      const a = typeof x === 'number' && typeof v === 'string' ? Number(v) : v;
      switch (op) {
        case '=': return a === x;
        case '!=': return a !== x;
        case '>': return a != null && a > x;
        case '>=': return a != null && a >= x;
        case '<': return a != null && a < x;
        case '<=': return a != null && a <= x;
        case 'in': return x.includes(a);
        case 'not in': return !x.includes(a);
        default: throw Object.assign(new Error(`Bad operator ${op}`), { status: 400 });
      }
    }
    if (dom[0] === 'OR') return dom.slice(1).some((d) => match(model, rec, d));
    const items = dom[0] === 'AND' ? dom.slice(1) : dom;
    return items.every((d) => match(model, rec, d));
  }

  const server = http.createServer(async (req, res) => {
    state.calls++;
    const send = (status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    const okAuth = auth === 'bearer' ? req.headers.authorization === `Bearer ${key}` : req.headers['x-api-key'] === key;
    if (!okAuth) return send(401, { message: 'Invalid credentials' });
    if (state.fail429 > 0) { state.fail429--; return send(429, { message: 'Slow down' }, { 'Retry-After': '0' }); }
    const m = req.url.match(/^\/api\/v2\/model\/([^/]+)\/(search_read|search_count)$/);
    if (!m || req.method !== 'PUT') return send(404, { message: 'Not found' });
    const model = decodeURIComponent(m[1]);
    if (!fields.has(model)) {
      state.requests.push({ model, op: m[2], missing: true });
      return send(404, { message: `Model ${model} not found` });
    }
    let body = '';
    for await (const c of req) body += c;
    const b = JSON.parse(body || '{}');
    state.requests.push({ model, op: m[2], body: b });
    const known = fields.get(model);
    try {
      let recs = [...db.get(model).values()].filter((r) => match(model, r, b.filters || []));
      if (m[2] === 'search_count') return send(200, recs.length);
      for (const f of b.fields || []) if (api.fail500.has(f)) return send(500, { message: 'Internal server error' });
      for (const f of b.fields || []) if (!known.has(f)) return send(400, { message: `Unknown field "${f}" on ${model}` });
      for (const f of b.fields || []) if (api.failOnPage.has(f) && (b.limit || 1000) > 1) return send(400, { message: f });
      recs.sort((x, y) => x.id - y.id);
      recs = recs.slice(b.offset || 0, (b.offset || 0) + (b.limit || 1000));
      if (model === 'product.product' && b.context?.locations) {
        // ignoreLocations mimics a Fulfil that answers every location with company-wide stock.
        const locs = api.ignoreLocations ? [...new Set([...api.stock.keys()].map((k) => Number(k.split(':')[0])))] : b.context.locations;
        recs = recs.map((r) => ({ ...r, quantity: locs.reduce((t, l) => t + (api.stock.get(`${l}:${r.id}`) || 0), 0) }));
      }
      return send(200, recs.map((r) => encodeOut(model, r, b.fields || ['id'], MONEY, DATES, DATETIMES)));
    } catch (e) {
      return send(e.status || 500, { message: e.message });
    }
  });

  api.listen = () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}/api/v2`)));
  api.close = () => new Promise((r) => server.close(r));
  return api;
}
