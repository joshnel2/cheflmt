// Valley (Fulfil, synced to Postgres) shown in the main dashboard windows and Claude's general tools.
// Only for people with Valley access; if the database isn't reachable, these return null and the
// window simply shows the person's own data, so a Valley hiccup never breaks the dashboard.
import { hasFinance, isAgentAccount } from './access.js';
import { financeConfigured } from './db.js';
import { safeError } from './secure.js';

const SOURCE = 'Fulfil (Valley)';
const cache = new Map(); // key -> { at, promise }
const TTL = 60e3;

function cached(key, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < TTL) return c.promise;
  const promise = fn();
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  return promise;
}

const allowed = (user) => !!user && hasFinance(user) && !isAgentAccount(user) && financeConfigured();

async function safely(label, fn) {
  try {
    return await fn();
  } catch (e) {
    console.error(`valley bridge (${label}):`, safeError(e));
    return null;
  }
}

function summary(user) {
  const names = (user.settings && user.settings.key_accounts) || [];
  return cached(`summary:${names.join('|')}`, async () => (await import('./pages.js')).valleySummary({ keyAccounts: names }));
}

const monthAt = (m) => `${m}-15T12:00:00.000Z`;

// Dashboard Central: monthly trends plus today's balances, as chart series.
export async function valleySeries(user) {
  if (!allowed(user)) return [];
  return (await safely('series', async () => {
    const s = await summary(user);
    const group = 'Valley Food Storage';
    // Ledger-based figures carry the estimate label while account categories are still guessed.
    const est = s.account_mapping && s.account_mapping.estimate ? { estimate: s.account_mapping.label } : {};
    const series = (name, unit, pick, extra = {}) => ({ name, unit, group, source: SOURCE, ...extra, points: s.months.filter((m) => pick(m) !== null && pick(m) !== undefined).map((m) => ({ at: monthAt(m.month), value: Number(pick(m)) })) });
    const today = new Date().toISOString();
    const point = (name, unit, v, extra = {}) => (v === null || v === undefined ? null : { name, unit, group, source: SOURCE, ...extra, points: [{ at: today, value: Number(v) }] });
    const h = s.headline || {};
    return [
      series('Valley invoiced revenue', '$', (m) => m.invoiced_revenue),
      series('Valley orders booked', '$', (m) => m.orders_booked),
      series('Valley gross margin', '%', (m) => m.gross_margin_pct, est),
      series('Valley net income', '$', (m) => m.net_income, est),
      point('Valley cash today', '$', h.cash_today, est),
      point('Valley receivables', '$', h.receivables),
      point('Valley payables', '$', h.payables),
      point('Inventory value (all companies in Fulfil)', '$', h.inventory),
    ].filter((x) => x && x.points.length);
  })) || [];
}

// Cold storage inventory window: Valley's on-hand by product from the nightly Fulfil snapshot.
export async function valleyInventoryRows(user) {
  if (!allowed(user)) return [];
  return (await safely('inventory', async () => {
    const inv = await cached('inventory', async () => (await import('./queries.js')).inventory({ limit: 100 }));
    if (!inv || !inv.top_products_by_value) return [];
    const where = inv.per_warehouse && !inv.per_warehouse.per_warehouse_available
      ? 'company-wide (per-warehouse not available)'
      : (inv.by_warehouse || []).map((w) => w.warehouse).filter(Boolean).join(', ') || 'Valley warehouses';
    return inv.top_products_by_value.map((p) => ({
      id: null, sku: p.sku, item: p.product, location: `Valley · ${where}`, brand: 'Valley Food Storage',
      on_hand: p.on_hand, unit: null, reorder_point: null, oldest_lot_date: null,
      days_of_supply: p.days_of_supply, sold_last_30_days: p.sold_last_30_days, value: p.value,
      low: p.days_of_supply !== null && p.days_of_supply < 21,
      as_of: inv.snapshot_date, source: SOURCE,
    }));
  })) || [];
}

// Key accounts: what Valley sold each key account (if anything).
export async function valleyAccountNotes(user) {
  if (!allowed(user)) return {};
  return (await safely('accounts', async () => (await summary(user)).key_account_matches || {})) || {};
}

// For Claude's business_metrics tool: the whole Valley picture in one object.
export async function valleyForTools(user) {
  if (!allowed(user)) return null;
  return safely('tools', async () => {
    const s = await summary(user);
    return { data_synced_at: s.data_synced_at, account_mapping: s.account_mapping, headline: s.headline, months: s.months, cash_outlook: s.cash_outlook, exceptions: s.exceptions, note: s.note || null };
  });
}
