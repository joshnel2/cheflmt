// Organization + onboarding a new person from the company template.
import { q, one } from './db.js';
import { createUser, log } from './auth.js';
import { DEFAULT_TEMPLATE } from './template.js';
import { CATALOG, PILOTS } from './catalog.js';
import { HttpError } from './http.js';

export async function ensureOrg(name = 'Chef LMT Foods', slug = 'chef-lmt') {
  let org = await one('SELECT * FROM organizations WHERE slug = $1', [slug]);
  if (!org) {
    org = await one('INSERT INTO organizations (name, slug, template) VALUES ($1,$2,$3) RETURNING *', [name, slug, JSON.stringify(DEFAULT_TEMPLATE)]);
  }
  for (const s of CATALOG) {
    await q(
      `INSERT INTO catalog_systems (org_id, name, category, brand, connection_path, connector_status, next_step, pilot, wave, people, status, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (org_id, name) DO NOTHING`,
      [org.id, s.name, s.category, s.brand, s.connection_path, s.connector_status, s.next_step, s.pilot, s.wave, s.people, s.status, s.sort],
    );
  }
  for (const p of PILOTS) {
    await q(
      `INSERT INTO pilots (org_id, name, who, systems, what, path, success) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (org_id, name) DO NOTHING`,
      [org.id, p.name, p.who, p.systems, p.what, p.path, p.success],
    );
  }
  return org;
}

export async function getOrg(id) {
  return one('SELECT id, name, slug, template FROM organizations WHERE id = $1', [id]);
}

// New person = template layout + their own agent name. No data is copied from anyone else.
export async function onboardUser({ orgId, email, name, password, passwordHash, agentName, timezone, role = 'user', keyAccounts = [], layout }, actorId = null) {
  const org = await getOrg(orgId);
  if (!org) throw new HttpError(400, 'Unknown organization.');
  const user = await createUser({
    orgId, email, name, password, passwordHash, role,
    agentName: String(agentName || 'Fred').slice(0, 40),
    timezone: timezone || 'America/New_York',
    layout: layout || org.template.default_layout || DEFAULT_TEMPLATE.default_layout,
    settings: { key_accounts: keyAccounts, auto_approve: [] },
  });
  await log(user.id, actorId ? 'admin' : 'system', actorId, 'user_created', { role });
  return user;
}

export async function addConnector(userId, { slug, label, scope = 'work', system = null }) {
  slug = String(slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  if (!slug) throw new HttpError(400, 'A connector needs a short id like "gmail" or "outlook-work".');
  label = String(label || slug).slice(0, 100);
  const row = await one(
    `INSERT INTO connectors (user_id, slug, label, scope, system) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id, slug) DO NOTHING RETURNING id, slug, label, scope, system, status, created_at`,
    [userId, slug, label, scope === 'personal' ? 'personal' : 'work', system],
  );
  if (!row) throw new HttpError(409, `You already have a connector called "${slug}".`);
  await log(userId, 'user', userId, 'connector_added', { slug });
  return row;
}
