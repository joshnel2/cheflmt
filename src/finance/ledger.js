// The ledger side of Valley's data: what each account is (cash, AR, revenue, COGS…), the monthly income statement,
// and balances on any date. Account categories come from Admin's mapping (valley.gl_account_map); accounts not mapped
// yet get a labelled guess from their Fulfil kind/type, name and code, so the pages work before anyone maps anything.
import { query } from './db.js';
import { backfillFrom } from './sync.js';

export const CATEGORIES = ['cash', 'ar', 'inventory', 'asset', 'ap', 'liability', 'equity', 'revenue', 'contra_revenue', 'cogs', 'opex', 'other_income', 'other_expense', 'ignore'];
// Income-statement categories carry their natural sign: revenue is a credit balance.
export const PL = ['revenue', 'contra_revenue', 'cogs', 'opex', 'other_income', 'other_expense'];
const CREDIT_NATURE = new Set(['revenue', 'other_income', 'ap', 'liability', 'equity']);

const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

export function guessCategory(a) {
  const name = String(a.name || '').toLowerCase();
  const code = String(a.code || '');
  const kind = String(a.kind || '').toLowerCase();
  if (kind === 'view') return 'ignore';
  if (kind === 'receivable' || a.t_rec) return 'ar';
  if (kind === 'payable' || a.t_pay) return 'ap';
  if (kind === 'stock' || a.t_stock || /inventor/.test(name)) return 'inventory';
  if (kind === 'revenue' || a.t_rev) return /return|discount|allowance|promo|rebate|chargeback|deduction|refund/.test(name) ? 'contra_revenue' : 'revenue';
  if (kind === 'expense' || a.t_exp) return /cost of (goods|sales)|\bcogs\b|freight[- ]in|landed|purchase price variance/.test(name) ? 'cogs' : 'opex';
  if (/\b(cash|bank|checking|savings|money market|petty|undeposited|paypal|stripe|shopify payments)\b/.test(name)) return 'cash';
  // US chart-of-accounts numbering as a last resort.
  const first = code.replace(/\D/g, '')[0];
  return { 1: 'asset', 2: 'liability', 3: 'equity', 4: 'revenue', 5: 'cogs', 6: 'opex', 7: 'opex', 8: 'other_expense', 9: 'other_expense' }[first] || 'asset';
}

// id -> { code, name, category, guessed }
export async function accountCategories() {
  const r = await query(`SELECT a.id, a.code, a.name, a.kind, t.receivable AS t_rec, t.payable AS t_pay, t.stock AS t_stock, t.revenue AS t_rev, t.expense AS t_exp, m.category
    FROM valley.v_account a LEFT JOIN valley.account_type t ON t.id = a.type_id LEFT JOIN valley.gl_account_map m ON m.account_id = a.id`);
  const out = new Map();
  for (const a of r.rows) out.set(a.id, { id: a.id, code: a.code, name: a.name, kind: a.kind, category: a.category || guessCategory(a), guessed: !a.category });
  return out;
}

// Whether the figures built on account categories (cash, balance sheet, ledger, income statement, cash forecast,
// month-end receivables/payables) rest on guesses. Counts guessed accounts that actually carry activity or a balance.
export const ESTIMATE_LABEL = 'Estimate - account mapping not confirmed';
let statusCache = null;
export async function mappingStatus() {
  if (statusCache && statusCache.until > Date.now()) return statusCache.value;
  const cats = await accountCategories();
  const guessed = [...cats.values()].filter((a) => a.guessed && a.category !== 'ignore');
  let used = [];
  if (guessed.length) {
    const r = await query(`SELECT a AS id FROM unnest($1::bigint[]) a
      WHERE EXISTS (SELECT 1 FROM valley.move_line ml WHERE ml.account_id = a)
         OR EXISTS (SELECT 1 FROM valley.account_balance b WHERE b.account_id = a AND coalesce(b.balance, 0) <> 0)`, [guessed.map((a) => a.id)]);
    const ids = new Set(r.rows.map((x) => Number(x.id)));
    used = guessed.filter((a) => ids.has(Number(a.id)));
  }
  const value = used.length
    ? {
      confirmed: false, estimate: true, label: ESTIMATE_LABEL, guessed_accounts: used.length,
      guessed_categories: [...new Set(used.map((a) => a.category))].sort(),
      applies_to: 'Cash, balance sheet, ledger and income statement (margin, net income), cash forecast and month-end receivables/payables figures. Invoice-based figures (sales, open invoices, aging) do not depend on the mapping.',
      note: `${used.length} account${used.length === 1 ? ' is' : 's are'} categorized by a guess from type, name or number. An admin can confirm them in Admin → Valley accounts.`,
    }
    : { confirmed: true, estimate: false, guessed_accounts: 0 };
  statusCache = { until: Date.now() + 30e3, value };
  return value;
}

export async function accountList() {
  const cats = await accountCategories();
  return [...cats.values()].sort((a, b) => String(a.code).localeCompare(String(b.code), undefined, { numeric: true }));
}

// Natural-sign amount for a category from debit - credit.
export const natural = (category, netDebit) => (CREDIT_NATURE.has(category) ? -netDebit : netDebit);

const POSTED = `(m.state IS NULL OR m.state = 'posted')`;
const LINE_DATE = 'coalesce(ml.date, m.date)';

// Net debit per account and month for posted journal items in [from, to].
async function monthlyNet(from, to) {
  const r = await query(`SELECT ml.account_id, to_char(date_trunc('month', ${LINE_DATE}), 'YYYY-MM') AS month,
      coalesce(sum(ml.debit), 0) - coalesce(sum(ml.credit), 0) AS net
    FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id
    WHERE ${LINE_DATE} BETWEEN $1 AND $2 AND ${POSTED} GROUP BY 1, 2`, [from, to]);
  return r.rows.map((x) => ({ account_id: x.account_id, month: x.month, net: Number(x.net) }));
}

// Income statement by month: revenue (net of contra), COGS, gross profit, opex, other, net income.
export async function incomeStatement(from, to) {
  const [cats, rows] = await Promise.all([accountCategories(), monthlyNet(from, to)]);
  const months = new Map();
  for (const x of rows) {
    const cat = cats.get(x.account_id)?.category;
    if (!PL.includes(cat)) continue;
    if (!months.has(x.month)) months.set(x.month, Object.fromEntries(PL.map((c) => [c, 0])));
    months.get(x.month)[cat] += natural(cat, x.net);
  }
  const anyGuess = [...cats.values()].some((a) => a.guessed && PL.includes(a.category));
  const cogsMapped = [...cats.values()].some((a) => a.category === 'cogs');
  return {
    guessed_mapping: anyGuess,
    has_cogs_accounts: cogsMapped,
    months: [...months.entries()].sort().map(([month, v]) => {
      const revenue = v.revenue - v.contra_revenue; // contra accounts (returns, discounts, deductions) are debit-natured
      const gross = revenue - v.cogs;
      const net = gross - v.opex + v.other_income - v.other_expense;
      return { month, gross_revenue: v.revenue, contra_revenue: v.contra_revenue, revenue, cogs: v.cogs, gross_profit: gross, gross_margin_pct: revenue ? (gross / revenue) * 100 : null, opex: v.opex, other_income: v.other_income, other_expense: v.other_expense, net_income: net };
    }),
  };
}

// Balance of every account at the end of `asOf`: the latest Fulfil-reported snapshot on or before the date, plus
// posted journal items after it. Without any snapshot it starts at zero from the backfill date (partial).
export async function balancesOn(asOf) {
  const snap = (await query('SELECT max(as_of) AS d FROM valley.account_balance WHERE as_of <= $1', [asOf])).rows[0].d;
  const base = new Map();
  if (snap) {
    // Only the reporting company's accounts (balances are per account, and accounts are per company).
    for (const r of (await query('SELECT account_id, balance FROM valley.account_balance WHERE as_of = $1 AND account_id IN (SELECT id FROM valley.v_account)', [snap])).rows) base.set(r.account_id, Number(r.balance || 0));
  }
  const after = snap || addDays(backfillFrom(), -1);
  if (after < asOf) {
    const r = await query(`SELECT ml.account_id, coalesce(sum(ml.debit),0) - coalesce(sum(ml.credit),0) AS net
      FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id
      WHERE ${LINE_DATE} > $1 AND ${LINE_DATE} <= $2 AND ${POSTED} GROUP BY 1`, [after, asOf]);
    for (const x of r.rows) base.set(x.account_id, (base.get(x.account_id) || 0) + Number(x.net));
  }
  return { as_of: asOf, from_snapshot: snap, partial: !snap, balances: base };
}

// The start of the fiscal year containing asOf (the reporting company's, from Fulfil); 1 January when none is synced.
export async function fiscalYearStart(asOf) {
  const r = await query(`SELECT start_date FROM valley.fiscalyear
    WHERE start_date <= $1 AND end_date >= $1
      AND ((SELECT company_id FROM valley.scope WHERE id = 1) IS NULL OR company_id IS NULL OR company_id = (SELECT company_id FROM valley.scope WHERE id = 1))
    ORDER BY start_date DESC LIMIT 1`, [asOf]);
  return r.rows[0]?.start_date || `${asOf.slice(0, 4)}-01-01`;
}

// Current-year earnings on a date: income-statement accounts from the fiscal-year start through asOf (credit = profit).
// Fulfil reports income-statement balances for the fiscal year of the date asked, so a snapshot taken inside this
// fiscal year is the starting point; journal items after it are added. Without one, journal items from the fiscal-year
// start (or the start of the synced history, whichever is later: then partial).
export async function currentYearEarnings(asOf, cats) {
  cats = cats || (await accountCategories());
  const fy = await fiscalYearStart(asOf);
  const plIds = [...cats.values()].filter((a) => PL.includes(a.category)).map((a) => a.id);
  if (!plIds.length) return { as_of: asOf, fiscal_year_start: fy, amount: 0, partial: false };
  const snap = (await query('SELECT max(as_of) AS d FROM valley.account_balance WHERE as_of <= $1 AND as_of >= $2', [asOf, fy])).rows[0].d;
  let net = 0;
  if (snap) net += Number((await query('SELECT coalesce(sum(balance),0) AS v FROM valley.account_balance WHERE as_of = $1 AND account_id = ANY($2)', [snap, plIds])).rows[0].v);
  const start = snap ? addDays(snap, 1) : [fy, backfillFrom()].sort().at(-1);
  if (start <= asOf) {
    net += Number((await query(`SELECT coalesce(sum(ml.debit),0) - coalesce(sum(ml.credit),0) AS v
      FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id
      WHERE ml.account_id = ANY($1) AND ${LINE_DATE} BETWEEN $2 AND $3 AND ${POSTED}`, [plIds, start, asOf])).rows[0].v);
  }
  return { as_of: asOf, fiscal_year_start: fy, amount: -net, partial: !snap && fy < backfillFrom() };
}

// Balance (natural sign) per category on a date. With { earnings: true } the balance sheet also gets
// current_year_earnings (part of equity), so assets = liabilities + equity + current-year earnings.
export async function categoryBalances(asOf, { earnings = false } = {}) {
  const [cats, b] = await Promise.all([accountCategories(), balancesOn(asOf)]);
  const out = {};
  for (const [id, v] of b.balances) {
    const c = cats.get(id)?.category || 'asset';
    if (c === 'ignore' || PL.includes(c)) continue;
    out[c] = (out[c] || 0) + natural(c, v);
  }
  if (!earnings) return { as_of: asOf, partial: b.partial, by_category: out };
  const e = await currentYearEarnings(asOf, cats);
  out.current_year_earnings = e.amount;
  return { as_of: asOf, partial: b.partial || e.partial, fiscal_year_start: e.fiscal_year_start, by_category: out };
}

// Month-end balances for some categories, for trend lines (one query per month; at most ~13 months).
export async function monthEndSeries(categories, months) {
  const out = [];
  for (const m of months) {
    const end = m.end;
    const cb = await categoryBalances(end);
    out.push({ month: m.month, as_of: end, partial: cb.partial, ...Object.fromEntries(categories.map((c) => [c, cb.by_category[c] || 0])) });
  }
  return out;
}

// Per-account balances for one category on a date (e.g. each bank account).
export async function accountsInCategory(category, asOf) {
  const [cats, b] = await Promise.all([accountCategories(), balancesOn(asOf)]);
  return [...cats.values()].filter((a) => a.category === category)
    .map((a) => ({ account_id: a.id, code: a.code, account: a.name, guessed: a.guessed, balance: natural(category, b.balances.get(a.id) || 0) }))
    .filter((a) => a.balance !== 0 || !a.guessed)
    .sort((x, y) => y.balance - x.balance);
}

// Net debit per account in a range (for budgets and the activity table).
export async function accountNet(from, to) {
  const r = await query(`SELECT ml.account_id, coalesce(sum(ml.debit),0) AS debit, coalesce(sum(ml.credit),0) AS credit
    FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id
    WHERE ${LINE_DATE} BETWEEN $1 AND $2 AND ${POSTED} GROUP BY 1`, [from, to]);
  return new Map(r.rows.map((x) => [x.account_id, { debit: Number(x.debit), credit: Number(x.credit) }]));
}

export async function setCategory(accountId, category, by) {
  statusCache = null;
  if (category === null || category === '' || category === 'auto') {
    await query('DELETE FROM valley.gl_account_map WHERE account_id = $1', [accountId]);
    return;
  }
  if (!CATEGORIES.includes(category)) throw Object.assign(new Error('Unknown category'), { status: 400 });
  const a = await query('SELECT 1 FROM valley.account WHERE id = $1', [accountId]);
  if (!a.rowCount) throw Object.assign(new Error('Unknown account'), { status: 404 });
  await query(`INSERT INTO valley.gl_account_map (account_id, category, updated_by, updated_at) VALUES ($1, $2, $3, now())
    ON CONFLICT (account_id) DO UPDATE SET category = EXCLUDED.category, updated_by = EXCLUDED.updated_by, updated_at = now()`, [accountId, category, by]);
}
