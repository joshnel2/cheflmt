// File bytes are locked with the owner's public key before they leave the function (see crypto.js), then stored
// in Vercel Blob (production) or ./.data/blobs (local). Only the owner's password can unlock them.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sealFile, openFile } from './crypto.js';

const LOCAL_DIR = path.resolve('.data/blobs');

export async function putSealed(userId, publicKeyPem, plain) {
  const sealed = sealFile(publicKeyPem, plain);
  const name = `u${userId}/${crypto.randomUUID()}.bin`;
  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { put } = await import('@vercel/blob');
    const blob = await put(`files/${name}`, sealed, { access: 'public', addRandomSuffix: true, contentType: 'application/octet-stream' });
    return blob.url;
  }
  const full = path.join(LOCAL_DIR, name);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, sealed);
  return `local:${name}`;
}

export async function getOpened(storageKey, privateKeyPem) {
  let sealed;
  if (storageKey.startsWith('local:')) {
    const full = path.join(LOCAL_DIR, storageKey.slice(6));
    if (!full.startsWith(LOCAL_DIR)) throw new Error('Bad storage key');
    sealed = await fs.readFile(full);
  } else {
    const r = await fetch(storageKey);
    if (!r.ok) throw new Error(`Blob fetch failed: ${r.status}`);
    sealed = Buffer.from(await r.arrayBuffer());
  }
  return openFile(privateKeyPem, sealed);
}
