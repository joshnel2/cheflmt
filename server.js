// Local development server: serves public/ like Vercel does (clean URLs) and sends dynamic paths to the router.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import './scripts/env.js';
import { handle } from './src/router.js';

const PORT = Number(process.env.PORT || 3000);
const ROOT = path.resolve('public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
const DYNAMIC = /^\/(api\/|mcp$|oauth\/|\.well-known\/)/;

http.createServer(async (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (DYNAMIC.test(pathname)) return handle(req, res);
  const candidates = pathname === '/' ? ['index.html'] : [pathname.slice(1), `${pathname.slice(1)}.html`];
  for (const c of candidates) {
    const full = path.join(ROOT, c);
    if (!full.startsWith(ROOT)) break;
    try {
      const body = await fs.readFile(full);
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    } catch {}
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
}).listen(PORT, () => console.log(`Communication Central on http://localhost:${PORT}`));
