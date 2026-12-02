// Column encryption for Valley data and safe error text.
//
// Sensitive text columns (party names, customer PO references, line descriptions, ledger memos, raw payloads of
// small optional models) are sealed with AES-256-GCM under FINANCE_ENCRYPTION_KEY before they reach Postgres.
// Amounts, dates and ids stay in the clear so the database can total them.
//
// Sealed format: 1 byte version (1) | 12 byte IV | 16 byte tag | ciphertext.
import crypto from 'node:crypto';

let cachedKey = null;
let cachedFrom = null;

export function financeKey() {
  const raw = process.env.FINANCE_ENCRYPTION_KEY || '';
  if (cachedKey && cachedFrom === raw) return cachedKey;
  const buf = Buffer.from(raw.trim(), 'base64');
  if (buf.length !== 32) {
    const e = new Error('FINANCE_ENCRYPTION_KEY must be 32 random bytes, base64-encoded (openssl rand -base64 32).');
    e.code = 'FINANCE_KEY';
    throw e;
  }
  cachedKey = buf;
  cachedFrom = raw;
  return buf;
}

export function seal(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', financeKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

export function open(buf) {
  if (!buf) return null;
  if (buf[0] !== 1) throw new Error('Unknown sealed column version');
  const d = crypto.createDecipheriv('aes-256-gcm', financeKey(), buf.subarray(1, 13));
  d.setAuthTag(buf.subarray(13, 29));
  return Buffer.concat([d.update(buf.subarray(29)), d.final()]).toString('utf8');
}

export function openJson(buf) {
  const s = open(buf);
  return s == null ? null : JSON.parse(s);
}

// Error text that is safe to log or store: no record values. Postgres and HTTP errors can quote the value that
// failed ("invalid input syntax ... "abc""), so anything quoted is removed, and the text is kept short.
export function safeError(e) {
  if (!e) return 'Unknown error';
  const parts = [];
  if (e.code && typeof e.code === 'string') parts.push(e.code);
  if (e.status) parts.push(`HTTP ${e.status}`);
  let msg = String(e.message || e)
    .replace(/"[^"]*"/g, '"…"')
    .replace(/'[^']*'/g, "'…'")
    .replace(/\([^)]*\)=\([^)]*\)/g, '(…)')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  parts.push(msg);
  return parts.join(' · ');
}
