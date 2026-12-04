// Fulfil REST API client (read-only). Valley Food Storage's instance: https://<FULFIL_SUBDOMAIN>.fulfil.io/api/v2
//
// Credentials come only from the environment (FULFIL_API_KEY, a personal access token). The token is sent as
// X-API-KEY; if the instance answers 401/403 to that, the client tries "Authorization: Bearer" once and keeps
// whichever works. Only search/read calls are made: nothing is ever written to Fulfil.
//
// Fulfil (Tryton) encodes dates, datetimes and decimals as {"__class__": ...} objects; decode() turns them into
// plain strings. Domain values built with { __date: 'YYYY-MM-DD' } / { __datetime: Date } are encoded on the way out.

export class FulfilError extends Error {
  constructor(status, message, model) {
    super(message);
    this.status = status;
    this.model = model;
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fulfilConfig() {
  const sub = (process.env.FULFIL_SUBDOMAIN || '').trim().toLowerCase();
  const key = (process.env.FULFIL_API_KEY || '').trim();
  const base = (process.env.FULFIL_BASE_URL || '').trim(); // tests and local proxies only
  if (!key) throw Object.assign(new Error('FULFIL_API_KEY is not set.'), { code: 'NO_FULFIL_KEY' });
  if (!base && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(sub)) throw Object.assign(new Error('FULFIL_SUBDOMAIN is missing or invalid (expected e.g. 365-holdings).'), { code: 'NO_FULFIL_SUBDOMAIN' });
  return { baseUrl: base ? base.replace(/\/$/, '') : `https://${sub}.fulfil.io/api/v2`, apiKey: key };
}

// ---------------------------------------------------------------- value encoding
function pad(n, w = 2) { return String(n).padStart(w, '0'); }

function encodeValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (v.__date) {
      const [y, m, d] = v.__date.split('-').map(Number);
      // Both the iso_string form and Tryton's component form, so either decoder accepts it.
      return { __class__: 'date', iso_string: v.__date, year: y, month: m, day: d };
    }
    if (v.__datetime) {
      const t = new Date(v.__datetime);
      const iso = `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
      return {
        __class__: 'datetime', iso_string: iso, year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(),
        hour: t.getUTCHours(), minute: t.getUTCMinutes(), second: t.getUTCSeconds(), microsecond: 0,
      };
    }
  }
  if (Array.isArray(v)) return v.map(encodeValue);
  return v;
}

export const encodeDomain = (domain) => encodeValue(domain);

export function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object') {
    const cls = v.__class__;
    if (cls === 'Decimal') return v.decimal !== undefined ? String(v.decimal) : String(v.value ?? '');
    if (cls === 'date') return v.iso_string ? String(v.iso_string).slice(0, 10) : `${v.year}-${pad(v.month)}-${pad(v.day)}`;
    if (cls === 'datetime') {
      let s = v.iso_string || `${v.year}-${pad(v.month)}-${pad(v.day)}T${pad(v.hour || 0)}:${pad(v.minute || 0)}:${pad(v.second || 0)}`;
      s = String(s).replace(' ', 'T');
      return /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? new Date(s).toISOString() : new Date(`${s}Z`).toISOString(); // Fulfil stores UTC
    }
    if (cls === 'time' || cls === 'timedelta' || cls === 'bytes') return null;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = decode(x);
    return out;
  }
  return v;
}

// ---------------------------------------------------------------- client
export class FulfilClient {
  constructor({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 60000, minIntervalMs = 150, backoffMs = 1000 } = fulfilConfig()) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.minIntervalMs = minIntervalMs;
    this.backoffMs = backoffMs;
    this.authMode = process.env.FULFIL_AUTH_MODE === 'bearer' ? 'bearer' : 'x-api-key';
    this.authSettled = false;
    this.lastCall = 0;
    this.calls = 0;
  }

  authHeaders() {
    return this.authMode === 'bearer' ? { Authorization: `Bearer ${this.apiKey}` } : { 'X-API-KEY': this.apiKey };
  }

  async request(method, path, body, model) {
    let attempt = 0;
    for (;;) {
      const wait = this.lastCall + this.minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastCall = Date.now();
      this.calls++;
      let r;
      try {
        r = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...this.authHeaders() },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (attempt++ < 3) { await sleep(this.backoffMs * 2 ** attempt); continue; }
        throw new FulfilError(0, `Could not reach Fulfil (${e.name || 'network error'})`, model);
      }
      if ((r.status === 401 || r.status === 403) && !this.authSettled && this.authMode === 'x-api-key') {
        this.authMode = 'bearer'; // try the other header once
        this.authSettled = true;
        continue;
      }
      // 429/502/503/504 are retried with backoff; a 500 only once (Fulfil also answers some bad requests with 500).
      if (RETRY_STATUS.has(r.status) && attempt < (r.status === 500 ? 1 : 5)) {
        attempt++;
        const ra = Number(r.headers.get('retry-after'));
        await r.arrayBuffer().catch(() => {});
        await sleep(ra > 0 ? Math.min(ra, 60) * 1000 : this.backoffMs * 2 ** attempt);
        continue;
      }
      const text = await r.text();
      if (!r.ok) throw new FulfilError(r.status, errorText(r.status, text), model);
      this.authSettled = true;
      try {
        return decode(text ? JSON.parse(text) : null);
      } catch {
        throw new FulfilError(r.status, 'Fulfil returned something that is not JSON', model);
      }
    }
  }

  // Records matching a domain, with the given fields. order: [['id', 'ASC']].
  async searchRead(model, { domain = [], fields = ['id'], offset = 0, limit = 500, order = [['id', 'ASC']], context } = {}) {
    const body = { filters: encodeDomain(domain), fields, offset, limit, order };
    if (context) body.context = encodeValue(context);
    const out = await this.request('PUT', `/model/${encodeURIComponent(model)}/search_read`, body, model);
    if (!Array.isArray(out)) throw new FulfilError(200, 'Unexpected search_read response shape', model);
    return out;
  }

  async searchCount(model, domain = [], context) {
    const body = { filters: encodeDomain(domain) };
    if (context) body.context = encodeValue(context);
    const n = await this.request('PUT', `/model/${encodeURIComponent(model)}/search_count`, body, model);
    return Number(n);
  }

  // Which of `fields` this instance doesn't have. A field counts as missing only when Fulfil answers 400/404 with a
  // message that names it; a 500, a timeout or any other error is thrown, so a bad moment never drops a field.
  // Throws FulfilError if even 'id' can't be read (model missing).
  async invalidFields(model, fields, context) {
    try {
      await this.searchRead(model, { fields: ['id', ...fields], limit: 1, context });
      return [];
    } catch (e) {
      // Network, auth and rate-limit failures say nothing about fields. Anything else: find the field one at a time.
      if (!(e instanceof FulfilError) || [0, 401, 403, 429].includes(e.status)) throw e;
    }
    await this.searchRead(model, { fields: ['id'], limit: 1, context }); // throws if the model itself is unavailable
    const bad = [];
    for (const f of fields) {
      try {
        await this.searchRead(model, { fields: ['id', f], limit: 1, context });
      } catch (e) {
        if (isRequestError(e) && namesField(e.message, f)) { bad.push(f); continue; }
        if (e instanceof FulfilError) throw new FulfilError(e.status, `${e.message} (while checking the field ${f})`, model);
        throw e;
      }
    }
    return bad;
  }
}

const isRequestError = (e) => e instanceof FulfilError && (e.status === 400 || e.status === 404);
export const namesField = (message, field) => new RegExp(`(^|[^A-Za-z0-9_])${field.replace(/[^A-Za-z0-9_]/g, '')}($|[^A-Za-z0-9_])`).test(String(message || ''));

// Fulfil error bodies are short JSON messages about the request (unknown field, bad domain). Keep them short and
// never include the request body.
function errorText(status, text) {
  let msg = '';
  try {
    const j = JSON.parse(text);
    msg = typeof j === 'string' ? j : (j && (j.message || j.error_description || j.error || j.description)) || '';
    if (typeof msg !== 'string') msg = JSON.stringify(msg);
  } catch {
    // A plain-text body (e.g. just the field name Fulfil couldn't read): keep it only if it is short.
    msg = text && text.length <= 120 ? text.trim() : '';
  }
  return `Fulfil said ${status}${msg ? `: ${msg.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`;
}
