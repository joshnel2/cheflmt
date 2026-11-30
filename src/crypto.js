// Passwords, tokens and per-person encryption.
//
// Each person has a keyring:
//   dk  - a random 256-bit data key that encrypts their data file and their files (AES-256-GCM)
//   priv/public - an RSA key pair; agents lock new data with the PUBLIC key (so they can add, never read)
// Both dk and priv are sealed with a key derived from THE PERSON'S PASSWORD (scrypt). Only their password opens them.
// While signed in (or when they approve Claude), the keys are sealed again with that session/token secret,
// which lives only in their browser cookie or Claude's token. The repo only ever holds ciphertext.
import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1 };

// ---------------------------------------------------------------- password hashes (only used before a keyring exists)
export function verifyPasswordHash(password, stored) {
  try {
    const [alg, iter, saltB64, hashB64] = String(stored).split('$');
    if (alg !== 'pbkdf2-sha256') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const got = crypto.pbkdf2Sync(String(password), Buffer.from(saltB64, 'base64'), +iter, expected.length, 'sha256');
    return crypto.timingSafeEqual(expected, got);
  } catch {
    return false;
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const h = crypto.pbkdf2Sync(String(password), salt, 210000, 32, 'sha256');
  return `pbkdf2-sha256$210000$${salt.toString('base64')}$${h.toString('base64')}`;
}

// ---------------------------------------------------------------- tokens
export const randomToken = (prefix = '', bytes = 32) => prefix + crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- AES-256-GCM: iv(12) | tag(16) | ciphertext
export function seal(key32, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key32, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function open(key32, sealed) {
  const buf = Buffer.from(sealed);
  const d = crypto.createDecipheriv('aes-256-gcm', key32, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

const passwordKey = (password, saltB64) => crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), 32, SCRYPT);
const secretKey = (secret, purpose) => crypto.createHash('sha256').update(`${purpose}:${secret}`).digest();

// ---------------------------------------------------------------- keyrings
export function newKeyring(password) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const keys = { dk: crypto.randomBytes(32).toString('base64'), priv: privateKey };
  return { keyring: { public_key: publicKey, ...wrapKeys(keys, password) }, keys };
}

export function wrapKeys(keys, password) {
  const salt = crypto.randomBytes(16).toString('base64');
  return { salt, sealed: seal(passwordKey(password, salt), Buffer.from(JSON.stringify(keys))).toString('base64') };
}

// Throws if the password is wrong.
export function unwrapKeys(keyring, password) {
  return JSON.parse(open(passwordKey(password, keyring.salt), Buffer.from(keyring.sealed, 'base64')).toString());
}

// Keys sealed for a session cookie, a Claude token, an OAuth code, etc.
export const sealKeysFor = (keys, secret) => seal(secretKey(secret, 'keys'), Buffer.from(JSON.stringify(keys))).toString('base64');
export const openKeysFor = (sealed, secret) => JSON.parse(open(secretKey(secret, 'keys'), Buffer.from(sealed, 'base64')).toString());

// ---------------------------------------------------------------- data file and files (data key)
export const sealData = (keys, buf) => seal(Buffer.from(keys.dk, 'base64'), buf);
export const openData = (keys, buf) => open(Buffer.from(keys.dk, 'base64'), buf);

// ---------------------------------------------------------------- inbox (public key: agents can write, never read)
// Layout: "CB1" | u16 wrapped-key length | RSA-OAEP(SHA-256) wrapped AES key | AES-GCM sealed contents
export function sealForOwner(publicKeyPem, plain) {
  const k = crypto.randomBytes(32);
  const wrapped = crypto.publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, k);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(wrapped.length);
  return Buffer.concat([Buffer.from('CB1'), len, wrapped, seal(k, plain)]);
}

export function openAsOwner(keys, blob) {
  const buf = Buffer.from(blob);
  if (buf.subarray(0, 3).toString() !== 'CB1') throw new Error('Unknown format');
  const n = buf.readUInt16BE(3);
  const k = crypto.privateDecrypt({ key: keys.priv, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, buf.subarray(5, 5 + n));
  return open(k, buf.subarray(5 + n));
}

// ---------------------------------------------------------------- agent outbox (approved actions for one agent key)
export const sealForAgent = (agentSecretKeyB64, plain) => seal(Buffer.from(agentSecretKeyB64, 'base64'), plain);
export const openForAgent = (agentSecretKeyB64, buf) => open(Buffer.from(agentSecretKeyB64, 'base64'), buf);
export const agentKeyFromToken = (token) => secretKey(token, 'agent').toString('base64');
