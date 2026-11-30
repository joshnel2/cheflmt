// A test agent: pushes sample emails, events, contacts, a meeting, metrics, account notes, inventory and
// deductions through the real push API with an agent key. All names and data are made up.
// Usage: npm run demo-agent -- --url http://localhost:3000 --key cc_ak_...
import './env.js';

const args = process.argv.slice(2);
const get = (f, d) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : d);
const BASE = get('--url', process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
const KEY = get('--key', process.env.DEMO_AGENT_KEY);
if (!KEY) {
  console.error('Create an agent key in Settings (pick your connectors), then run:\n  npm run demo-agent -- --url http://localhost:3000 --key cc_ak_...');
  process.exit(1);
}

async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error || ''}`);
  return j;
}

const H = 3600e3;
const at = (hoursFromNow) => new Date(Date.now() + hoursFromNow * H).toISOString();
const today = (h, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };

const who = await api('/api/agent/whoami');
const slugs = who.connectors.map((c) => c.slug);
const pick = (...prefs) => prefs.find((p) => slugs.includes(p)) || slugs[0];
console.log(`Key "${who.key}" for ${who.user}; connectors: ${slugs.join(', ')}`);

const work = pick('outlook-work');
const personalMail = pick('gmail', 'yahoo');
const personalCal = pick('google-calendar', 'icloud-calendar');
const contacts = pick('apple-contacts', 'outlook-work');
const meetingsSrc = pick('claude-meetings', 'teams', 'outlook-work');
const erp = pick('fulfil');

const pushes = [
  [work, [
    { kind: 'email', external_id: 'demo-e1', title: "Nathan's Q1 promo calendar — need your sign-off by Thursday", author: 'Dana Ruiz', occurred_at: at(-3),
      body: "Hi Steven,\nAttached is the Q1 promo calendar for Nathan's pretzels. We need your sign-off on the two TPR weeks by Thursday so we can lock the Walmart slots. Can you confirm the $0.50 off depth works for margin?\nThanks,\nDana",
      data: { direction: 'in', unread: true, thread_id: 't1', from_email: 'dana@example.com' } },
    { kind: 'email', external_id: 'demo-e2', title: 'Smithfield pricing update for 2027', author: 'Mark Ellis', occurred_at: at(-5),
      body: 'Steven, Smithfield is moving list price up 4.5% effective Feb 1. Do you want to meet this week to discuss how we pass it through?',
      data: { direction: 'in', unread: true, thread_id: 't2', from_email: 'mark@example.com' } },
    { kind: 'email', external_id: 'demo-e3', title: 'Your weekly industry newsletter', author: 'Food Business Digest', occurred_at: at(-6),
      body: 'Top stories this week in frozen foods...', data: { direction: 'in', unread: true, thread_id: 't3', from_email: 'news@example.com' } },
    { kind: 'email', external_id: 'demo-e4', title: 'Monogram co-pack proposal', author: 'Steven Marlowe', occurred_at: at(-80),
      body: 'Team, attached is our proposal for the Monogram co-pack run. Can you confirm volumes by Friday?',
      data: { direction: 'out', thread_id: 't4', to: ['buyer@example.com'] } },
    { kind: 'event', external_id: 'demo-c1', title: 'Valley Food Storage weekly ops', starts_at: today(10), ends_at: today(11), data: { location: 'Teams' } },
    { kind: 'event', external_id: 'demo-c2', title: "Call with Nathan's brand team", starts_at: today(10, 30), ends_at: today(11, 15), data: { location: 'Zoom' } },
    { kind: 'event', external_id: 'demo-c3', title: 'Fillo Factory plant visit', starts_at: at(26), ends_at: at(29), data: { location: 'Northvale, NJ' } },
    { kind: 'account', external_id: 'demo-a1', title: "Nathan's", status: 'On track', occurred_at: at(-20), body: 'Q1 promo calendar pending sign-off. Walmart TPR slots held until Thursday.', data: { account: "Nathan's" } },
    { kind: 'account', external_id: 'demo-a2', title: 'Smithfield', status: 'Watch', occurred_at: at(-30), body: '4.5% list price increase effective Feb 1. Pass-through plan needed.', data: { account: 'Smithfield' } },
    { kind: 'inventory', external_id: 'demo-i1', title: 'Soft pretzel 6ct', occurred_at: at(-12), data: { sku: 'NP-6CT', location: 'A&D Cold Storage', on_hand: 840, unit: 'cases', reorder_point: 1200, oldest_lot_date: '2026-08-02', brand: "Nathan's" } },
    { kind: 'inventory', external_id: 'demo-i2', title: 'Soft pretzel 6ct', occurred_at: at(-12), data: { sku: 'NP-6CT', location: 'First Choice Freezer (ChefLMT)', on_hand: 2310, unit: 'cases', reorder_point: 1200, oldest_lot_date: '2026-10-15', brand: "Nathan's" } },
    { kind: 'inventory', external_id: 'demo-i3', title: 'Mustard cup 24ct', occurred_at: at(-12), data: { sku: 'WM-MUS-24', location: 'RJW', on_hand: 410, unit: 'cases', reorder_point: 300, oldest_lot_date: '2026-11-01', brand: 'Walmart Mustard' } },
    { kind: 'deduction', external_id: 'demo-d1', title: 'Walmart deduction 88213 — shortage', status: 'open', occurred_at: at(-200), data: { retailer: 'Walmart', amount: 4820.5, invoice: 'INV-10442', reason_code: '22 Shortage', recommendation: 'Dispute: POD shows full delivery' } },
    { kind: 'deduction', external_id: 'demo-d2', title: 'Kroger claim 5531 — promo', status: 'open', occurred_at: at(-150), data: { retailer: 'Kroger', amount: 1260, invoice: 'INV-10391', reason_code: 'Promo allowance', recommendation: 'Valid: matches Q3 promo agreement' } },
  ]],
  [personalMail, [
    { kind: 'email', external_id: 'demo-p1', title: 'Flight confirmation: Newark → Palm Beach, Dec 19', author: 'United Airlines', occurred_at: at(-9), scope: 'personal',
      body: 'Your trip is confirmed. Departs EWR 8:05am Dec 19.', data: { direction: 'in', unread: false, thread_id: 'p1', from_email: 'noreply@example.com' } },
  ]],
  [personalCal, [
    { kind: 'event', external_id: 'demo-pc1', title: "Emma's holiday concert", scope: 'personal', starts_at: today(18), ends_at: today(19, 30), data: { family_member: 'Emma', location: 'School auditorium' } },
    { kind: 'travel', external_id: 'demo-pc2', title: 'Family trip to Palm Beach', scope: 'personal', starts_at: at(24 * 19), ends_at: at(24 * 26), data: { category: 'travel' } },
  ]],
  [contacts, [
    { kind: 'contact', external_id: 'demo-k1', title: 'Dana Ruiz', data: { email: 'dana@example.com', phone: '+1 (201) 555-0101', company: "Nathan's" } },
    { kind: 'contact', external_id: 'demo-k2', title: 'Dana Ruiz', data: { email: 'DANA@example.com', company: "Nathan's Famous" } },
    { kind: 'contact', external_id: 'demo-k3', title: 'Old Vendor Contact', data: { email: 'old@example.com', last_interaction_at: '2021-03-01' } },
  ]],
  [meetingsSrc, [
    { kind: 'meeting', external_id: 'demo-m1', title: 'Leadership sync', starts_at: at(-26), ends_at: at(-25),
      body: 'Discussed Q1 promo plan, Smithfield increase and Valley Shopify launch.',
      data: { action_items: [{ title: 'Send Smithfield pass-through proposal to sales team', owner: 'Steven', due: at(48) }, { title: 'Book Fillo Factory visit agenda', owner: 'Steven' }, { title: 'Update Shopify banner', owner: 'Diana' }] } },
  ]],
  [erp, Array.from({ length: 8 }, (_, w) => [
    { kind: 'metric', external_id: `demo-rev-${w}`, title: 'Valley weekly revenue', occurred_at: at(-24 * 7 * (7 - w)), data: { name: 'Valley weekly revenue', value: 41000 + w * 1800 + (w % 3) * 2500, unit: '$', group: 'Valley Food Storage' } },
    { kind: 'metric', external_id: `demo-ord-${w}`, title: 'Valley orders shipped', occurred_at: at(-24 * 7 * (7 - w)), data: { name: 'Valley orders shipped', value: 520 + w * 14 - (w % 2) * 30, unit: 'orders', group: 'Valley Food Storage' } },
  ]).flat()],
];

const byConnector = new Map();
for (const [slug, items] of pushes) byConnector.set(slug, [...(byConnector.get(slug) || []), ...items]);
for (const [slug, items] of byConnector) {
  const r = await api('/api/agent/items', { connector: slug, items });
  console.log(`  ${slug}: ${r.inserted} new, ${r.updated} updated`);
}
console.log('Done. Open the dashboard to see it. Run `npm run run-jobs -- --force` to triage and write the morning brief.');
