// All storage lives in the GitHub repo (branch "data"), through the GitHub contents API.
// Without GITHUB_TOKEN (local tries, tests) the same layout is kept in a folder (or memory).
//
//   get(path)               -> { buf, sha } | null
//   put(path, buf, sha)     -> new sha   (sha = null to create; throws Conflict if someone else changed it)
//   del(path, sha)
//   list(dir)               -> [names]
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class Conflict extends Error {}

const BRANCH = process.env.GITHUB_DATA_BRANCH || 'data';
const REPO = process.env.GITHUB_REPO || 'joshnel2/cheflmt';
const API = 'https://api.github.com';

function headers() {
  return {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'chef-lmt-dashboard',
  };
}

async function gh(method, url, body) {
  const r = await fetch(`${API}/repos/${REPO}${url}`, {
    method,
    headers: { ...headers(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 404) return { status: 404, data: null };
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  if (r.status === 409 || r.status === 422) {
    const msg = (data && data.message) || '';
    if (/sha|does not match|expected|conflict/i.test(msg)) throw new Conflict(msg);
    throw new Error(`GitHub ${r.status}: ${msg}`);
  }
  if (r.status === 401 || r.status === 403) throw new Error(`GitHub refused access (${r.status}). Check GITHUB_TOKEN has Contents read/write on ${REPO}.`);
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(data && data.message) || ''}`);
  return { status: r.status, data };
}

let branchReady = null;
function ensureBranch() {
  if (!branchReady) {
    branchReady = (async () => {
      const has = await gh('GET', `/git/ref/heads/${BRANCH}`);
      if (has.status !== 404) return;
      const repo = await gh('GET', '');
      const base = await gh('GET', `/git/ref/heads/${repo.data.default_branch}`);
      await gh('POST', '/git/refs', { ref: `refs/heads/${BRANCH}`, sha: base.data.object.sha }).catch((e) => {
        if (!/already exists/i.test(e.message)) throw e;
      });
    })().catch((e) => { branchReady = null; throw e; });
  }
  return branchReady;
}

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

const github = {
  async get(p) {
    await ensureBranch();
    const r = await gh('GET', `/contents/${enc(p)}?ref=${BRANCH}`);
    if (r.status === 404 || Array.isArray(r.data)) return null;
    let b64 = r.data.content;
    if (!b64 || r.data.encoding === 'none') {
      const blob = await gh('GET', `/git/blobs/${r.data.sha}`);
      b64 = blob.data.content;
    }
    return { buf: Buffer.from(b64, 'base64'), sha: r.data.sha };
  },
  async put(p, buf, sha) {
    await ensureBranch();
    const r = await gh('PUT', `/contents/${enc(p)}`, {
      message: `update ${p.split('/').slice(0, 2).join('/')}`,
      content: Buffer.from(buf).toString('base64'),
      branch: BRANCH,
      ...(sha ? { sha } : {}),
    });
    if (r.status === 404) throw new Error(`GitHub: repository ${REPO} not found or not accessible with GITHUB_TOKEN.`);
    return r.data.content.sha;
  },
  async del(p, sha) {
    await ensureBranch();
    await gh('DELETE', `/contents/${enc(p)}`, { message: `remove ${p.split('/').slice(0, 2).join('/')}`, sha, branch: BRANCH });
  },
  async list(dir) {
    await ensureBranch();
    const r = await gh('GET', `/contents/${enc(dir)}?ref=${BRANCH}`);
    return Array.isArray(r.data) ? r.data.map((e) => e.name) : [];
  },
};

// Local folder (or memory) with the same behavior, including sha conflicts.
function localBackend(root) {
  const mem = new Map();
  const shaOf = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
  const full = (p) => {
    const f = path.resolve(root, p);
    if (!f.startsWith(path.resolve(root))) throw new Error('Bad path');
    return f;
  };
  const read = async (p) => {
    if (!root) return mem.get(p) || null;
    try { return await fs.readFile(full(p)); } catch { return null; }
  };
  return {
    async get(p) {
      const buf = await read(p);
      return buf ? { buf: Buffer.from(buf), sha: shaOf(buf) } : null;
    },
    async put(p, buf, sha) {
      const cur = await read(p);
      if ((cur ? shaOf(cur) : null) !== (sha || null)) throw new Conflict('changed');
      const b = Buffer.from(buf);
      if (!root) mem.set(p, b);
      else { await fs.mkdir(path.dirname(full(p)), { recursive: true }); await fs.writeFile(full(p), b); }
      return shaOf(b);
    },
    async del(p, sha) {
      const cur = await read(p);
      if (!cur) return;
      if (shaOf(cur) !== sha) throw new Conflict('changed');
      if (!root) mem.delete(p);
      else await fs.rm(full(p), { force: true });
    },
    async list(dir) {
      if (!root) {
        const pre = dir.replace(/\/$/, '') + '/';
        return [...new Set([...mem.keys()].filter((k) => k.startsWith(pre)).map((k) => k.slice(pre.length).split('/')[0]))];
      }
      try { return await fs.readdir(full(dir)); } catch { return []; }
    },
  };
}

let backend = null;
function be() {
  if (!backend) {
    if (process.env.GITHUB_TOKEN) backend = github;
    else if (process.env.DATA_DIR === 'memory') backend = localBackend(null);
    else backend = localBackend(process.env.DATA_DIR || path.resolve('.data/repo'));
  }
  return backend;
}

export const storageMode = () => (process.env.GITHUB_TOKEN ? `github:${REPO}@${BRANCH}` : process.env.DATA_DIR === 'memory' ? 'memory' : 'local folder');
export const resetBackend = () => { backend = null; };

export const get = (p) => be().get(p);
export const put = (p, buf, sha) => be().put(p, buf, sha);
export const del = (p, sha) => be().del(p, sha);
export const list = (dir) => be().list(dir);

export async function getJson(p) {
  const r = await get(p);
  return r ? { value: JSON.parse(r.buf.toString('utf8')), sha: r.sha } : null;
}

export const putJson = (p, value, sha) => put(p, Buffer.from(JSON.stringify(value, null, 1)), sha);

// Read-modify-write with retry on conflicts. fn(current|null) returns the new value (or undefined to skip).
export async function updateJson(p, fn, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const cur = await getJson(p);
    const next = await fn(cur ? cur.value : null);
    if (next === undefined) return cur ? cur.value : null;
    try {
      await putJson(p, next, cur ? cur.sha : null);
      return next;
    } catch (e) {
      if (!(e instanceof Conflict) || i === tries - 1) throw e;
    }
  }
}

export async function remove(p) {
  const cur = await get(p);
  if (cur) await del(p, cur.sha).catch((e) => { if (!(e instanceof Conflict)) throw e; });
}
