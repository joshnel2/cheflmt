// Daily housekeeping (no AI here: Claude does the thinking through the MCP).
// Vercel Cron calls /api/cron/daily.
import { q, one } from './db.js';
import { log } from './auth.js';
import * as data from './data.js';

// Meetings whose source (e.g. Claude Meetings) already lists action items: turn this person's items into to-dos.
export async function meetingActions(user) {
  const meetings = await q(
    `SELECT id, data FROM items
      WHERE user_id = $1 AND kind = 'meeting' AND triaged_at IS NULL AND archived_at IS NULL
        AND jsonb_typeof(data->'action_items') = 'array'
      ORDER BY coalesce(starts_at, occurred_at) DESC LIMIT 50`,
    [user.id],
  );
  const first = user.name.split(' ')[0].toLowerCase();
  let added = 0;
  for (const m of meetings) {
    for (const a of m.data.action_items) {
      const title = typeof a === 'string' ? a : a && (a.title || a.text);
      const owner = a && typeof a === 'object' && a.owner ? String(a.owner).toLowerCase() : '';
      if (!title || (owner && !owner.includes(first) && owner !== 'me')) continue;
      const due = a && typeof a === 'object' && a.due && !isNaN(new Date(a.due)) ? a.due : null;
      const r = await data.addTodo(user.id, { title, due_at: due, source: 'meeting', item_id: m.id }, ['system', 'meetings']).catch(() => null);
      if (r && !r.duplicate) added++;
    }
  }
  if (meetings.length) await q('UPDATE items SET triaged_at = now() WHERE user_id = $1 AND id = ANY($2::bigint[])', [user.id, meetings.map((m) => m.id)]);
  return added;
}

// Duplicate contacts (same email, phone or name) and long-inactive ones become approval requests. Archive, never delete.
export async function contactCleanup(user) {
  const groups = await q(
    `WITH c AS (
       SELECT id, title, data, updated_at,
              lower(nullif(trim(coalesce(data->>'email', data->'emails'->>0, '')), '')) AS email,
              nullif(regexp_replace(coalesce(data->>'phone', data->'phones'->>0, ''), '\\D', '', 'g'), '') AS phone,
              lower(regexp_replace(title, '\\s+', ' ', 'g')) AS name
         FROM items WHERE user_id = $1 AND kind = 'contact' AND archived_at IS NULL)
     SELECT key, array_agg(id ORDER BY updated_at DESC) AS ids FROM (
       SELECT 'email:' || email AS key, id, updated_at FROM c WHERE email IS NOT NULL
       UNION ALL SELECT 'phone:' || right(phone, 10), id, updated_at FROM c WHERE length(phone) >= 10
       UNION ALL SELECT 'name:' || name, id, updated_at FROM c WHERE length(name) > 4
     ) k GROUP BY key HAVING count(DISTINCT id) > 1 LIMIT 50`,
    [user.id],
  );
  const pending = await q(`SELECT payload FROM approvals WHERE user_id = $1 AND action_type = 'merge_contacts' AND status IN ('pending','rejected')`, [user.id]);
  const seen = new Set(pending.flatMap((p) => [Number(p.payload.keep_id), ...(p.payload.merge_ids || []).map(Number)]));
  let proposed = 0;
  for (const g of groups) {
    const ids = [...new Set(g.ids.map(Number))];
    if (ids.some((id) => seen.has(id))) continue;
    const [keep, ...dupes] = ids;
    const [field, ...rest] = g.key.split(':');
    await data.createApproval(user, {
      action_type: 'merge_contacts',
      title: `Merge ${dupes.length + 1} contacts that share the same ${field}`,
      detail: `These contacts share ${field} "${rest.join(':')}". Keep the most recently updated one and archive the others.`,
      payload: { keep_id: keep, merge_ids: dupes },
    }, 'cron');
    ids.forEach((id) => seen.add(id));
    proposed++;
  }
  const inactive = await q(
    `SELECT id FROM items WHERE user_id = $1 AND kind = 'contact' AND archived_at IS NULL
        AND cc_time(data->>'last_interaction_at') < now() - interval '3 years'
      LIMIT 200`,
    [user.id],
  );
  const already = await one(`SELECT 1 FROM approvals WHERE user_id = $1 AND action_type = 'archive_contacts' AND status = 'pending'`, [user.id]);
  if (inactive.length && !already) {
    await data.createApproval(user, {
      action_type: 'archive_contacts',
      title: `Archive ${inactive.length} contacts with no contact in 3+ years`,
      detail: 'They are archived (hidden), never deleted, and can be restored.',
      payload: { contact_ids: inactive.map((r) => Number(r.id)) },
    }, 'cron');
    proposed++;
  }
  return proposed;
}

// Connectors that have gone quiet for 2+ days are marked so the person and admin can see it.
async function staleConnectors() {
  const rows = await q(
    `UPDATE connectors SET status = 'error', last_error = 'No data received in 48 hours'
      WHERE status = 'healthy' AND last_push_at < now() - interval '48 hours' RETURNING user_id, slug`,
  );
  for (const r of rows) await log(r.user_id, 'system', 'cron', 'connector_stale', { connector: r.slug });
  return rows.length;
}

export async function runDaily({ onlyUserId = null } = {}) {
  const report = { users: 0, meeting_todos: 0, cleanup_proposals: 0, stale_connectors: 0, errors: [] };
  const users = await q(
    `SELECT id, org_id, email, name, role, timezone, agent_name, layout, settings FROM users WHERE disabled_at IS NULL ${onlyUserId ? 'AND id = $1' : ''} ORDER BY id`,
    onlyUserId ? [onlyUserId] : [],
  );
  for (const user of users) {
    report.users++;
    for (const [name, fn, key] of [['meetings', meetingActions, 'meeting_todos'], ['cleanup', contactCleanup, 'cleanup_proposals']]) {
      try {
        report[key] += await fn(user);
      } catch (e) {
        report.errors.push(`${user.id}:${name}: ${e.message}`);
        await log(user.id, 'system', 'cron', 'job_failed', { job: name, error: String(e.message).slice(0, 300) });
      }
    }
  }
  report.stale_connectors = await staleConnectors().catch((e) => (report.errors.push(`stale: ${e.message}`), 0));
  return report;
}
