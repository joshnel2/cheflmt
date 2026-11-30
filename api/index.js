// The single Vercel function. vercel.json rewrites /api/*, /mcp, /oauth/* and /.well-known/* here.
import { handle } from '../src/router.js';

export const config = { api: { bodyParser: false } };

export default function handler(req, res) {
  return handle(req, res);
}
