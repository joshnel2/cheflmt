// Passwords, tokens and per-person encryption.
//
// Each person has their own key pair. The private key is sealed with a key derived from THEIR PASSWORD,
// so only their password can open their files. Files are locked with the person's public key, which means
// agents can add files while the person is away, but nobody (not admins, not the database host) can read
// them without that person's password. On sign-in the private key is unsealed and kept for the session,
// sealed again with the session token that lives only in the person's browser cookie.
import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

// ---------------------------------------------------------------- password hashes
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts[0] === 'scrypt') {
      const [, N, r, p, saltB64, hashB64] = parts;
      const expected = Buffer.from(hashB64, 'base64');
      const got = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, { N: +N, r: +r, p: +p });
      return crypto.timingSafeEqual(expected, got);
    }
    if (parts[0] === 'pbkdf2-sha256') {
      // Used only for the first accounts, whose hashes were made outside Node; upgraded to scrypt on first sign-in.
      const [, iter, saltB64, hashB64] = parts;
      const expected = Buffer.from(hashB64, 'base64');
      const got = crypto.pbkdf2Sync(password, Buffer.from(saltB64, 'base64'), +iter, expected.length, 'sha256');
      return crypto.timingSafeEqual(expected, got);
    }
    return false;
  } catch {
    return false;
  }
}

export const needsRehash = (stored) => !String(stored).startsWith('scrypt$');

// A burned hash so login timing is the same whether or not the account exists.
export const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

// ---------------------------------------------------------------- tokens
export function randomToken(prefix = '', bytes = 32) {
  return prefix + crypto.randomBytes(bytes).toString('base64url');
}

// Tokens are high-entropy, so a plain SHA-256 is the right way to store them.
export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- symmetric sealing (AES-256-GCM)
// Layout: iv(12) | tag(16) | ciphertext, base64 when stored as text.
function seal(key32, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key32, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function open(key32, sealed) {
  const buf = Buffer.from(sealed);
  const d = crypto.createDecipheriv('aes-256-gcm', key32, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}

const passwordKey = (password, saltB64) =>
  crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), 32, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });

const tokenKey = (token) => crypto.createHash('sha256').update(`cc-session-key:${token}`).digest();

// ---------------------------------------------------------------- per-person keys
export function newUserKeys(password) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const salt = crypto.randomBytes(16).toString('base64');
  return {
    public_key: publicKey,
    key_salt: salt,
    private_key_enc: seal(passwordKey(password, salt), Buffer.from(privateKey)).toString('base64'),
    private_key: privateKey,
  };
}

// Throws if the password is wrong.
export function unlockPrivateKey(user, password) {
  return open(passwordKey(password, user.key_salt), Buffer.from(user.private_key_enc, 'base64')).toString();
}

export function resealPrivateKey(privateKeyPem, newPassword) {
  const salt = crypto.randomBytes(16).toString('base64');
  return { key_salt: salt, private_key_enc: seal(passwordKey(newPassword, salt), Buffer.from(privateKeyPem)).toString('base64') };
}

export const sealForSession = (privateKeyPem, token) => seal(tokenKey(token), Buffer.from(privateKeyPem)).toString('base64');
export const openFromSession = (sealedB64, token) => open(tokenKey(token), Buffer.from(sealedB64, 'base64')).toString();

// ---------------------------------------------------------------- files
// Layout: "CF1" | u16 wrapped-key length | RSA-OAEP(SHA-256) wrapped AES key | AES-GCM sealed contents
export function sealFile(publicKeyPem, plain) {
  const fileKey = crypto.randomBytes(32);
  const wrapped = crypto.publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, fileKey);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(wrapped.length);
  return Buffer.concat([Buffer.from('CF1'), len, wrapped, seal(fileKey, plain)]);
}

export function openFile(privateKeyPem, blob) {
  const buf = Buffer.from(blob);
  if (buf.subarray(0, 3).toString() !== 'CF1') throw new Error('Unknown file format');
  const n = buf.readUInt16BE(3);
  const fileKey = crypto.privateDecrypt({ key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, buf.subarray(5, 5 + n));
  return open(fileKey, buf.subarray(5 + n));
}
