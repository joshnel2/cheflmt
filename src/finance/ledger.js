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

// Balance of every account at the end of `asOf`. Fulfil ignores the date (and fiscal-year) context on balance reads, so
// every balance it gives is "as of when it was read". The latest such read is the anchor and earlier dates are rolled
// back from it with the synced journal items: balance at D = balance read at T - items dated after D that existed at T
// + items created after T dated on or before D. Dates before the synced history (earlier than the day before
// FULFIL_BACKFILL_FROM) can't be worked out and come back as no_data. Without any read yet: journal items from the start
// of the history (partial).
async function anchor() {
  const r = (await query('SELECT as_of, max(synced_at) AS t FROM valley.account_balance WHERE as_of = (SELECT max(as_of) FROM valley.account_balance) GROUP BY as_of')).rows[0];
  return r ? { as_of: r.as_of, at: r.t } : null;
}

// Net debit per account of posted items: dated after `after` (and on or before `upTo` when given), created at or
// before `createdBy` / after `createdAfter` when given.
async function netLines({ after, upTo, createdBy, createdAfter, accounts }) {
  const where = [POSTED];
  const params = [];
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (after) where.push(`${LINE_DATE} > ${p(after)}`);
  if (upTo) where.push(`${LINE_DATE} <= ${p(upTo)}`);
  if (createdBy) where.push(`coalesce(ml.create_date, ml.synced_at) <= ${p(createdBy)}`);
  if (createdAfter) where.push(`coalesce(ml.create_date, ml.synced_at) > ${p(createdAfter)}`);
  if (accounts) where.push(`ml.account_id = ANY(${p(accounts)})`);
  const r = await query(`SELECT ml.account_id, coalesce(sum(ml.debit),0) - coalesce(sum(ml.credit),0) AS net
    FROM valley.v_move_line ml LEFT JOIN valley.move m ON m.id = ml.move_id WHERE ${where.join(' AND ')} GROUP BY 1`, params);
  return r.rows.map((x) => [x.account_id, Number(x.net)]);
}

export const historyStart = () => addDays(backfillFrom(), -1);

export async function balancesOn(asOf) {
  const start = historyStart();
  const base = new Map();
  if (asOf < start) return { as_of: asOf, from_snapshot: null, partial: true, no_data: true, balances: base };
  const a = await anchor();
  const add = (rows, sign) => { for (const [id, v] of rows) base.set(id, (base.get(id) || 0) + sign * v); };
  if (a) {
    // Only the reporting company's accounts (balances are per account, and accounts are per company).
    for (const r of (await query('SELECT account_id, balance FROM valley.account_balance WHERE as_of = $1 AND account_id IN (SELECT id FROM valley.v_account)', [a.as_of])).rows) base.set(r.account_id, Number(r.balance || 0));
    add(await netLines({ after: asOf, createdBy: a.at }), -1);
    add(await netLines({ upTo: asOf, after: start, createdAfter: a.at }), 1);
  } else {
    add(await netLines({ after: start, upTo: asOf }), 1);
  }
  return { as_of: asOf, from_snapshot: a?.as_of || null, partial: !a, no_data: false, balances: base };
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
// Fulfil's income-statement balances cover the current fiscal year, so when asOf is in the same fiscal year as the
// latest balance read, earnings are rolled back from it like any balance. For an earlier fiscal year they are summed
// from journal items (partial when that year started before the synced history).
export async function currentYearEarnings(asOf, cats) {
  cats = cats || (await accountCategories());
  const fy = await fiscalYearStart(asOf);
  const plIds = [...cats.values()].filter((a) => PL.includes(a.category)).map((a) => a.id);
  if (!plIds.length) return { as_of: asOf, fiscal_year_start: fy, amount: 0, partial: false };
  const sum = (rows) => rows.reduce((t, [, v]) => t + v, 0);
  const a = await anchor();
  if (a && a.as_of >= asOf && (await fiscalYearStart(a.as_of)) === fy) {
    const snap = Number((await query('SELECT coalesce(sum(balance),0) AS v FROM valley.account_balance WHERE as_of = $1 AND account_id = ANY($2)', [a.as_of, plIds])).rows[0].v);
    const net = snap - sum(await netLines({ after: asOf, createdBy: a.at, accounts: plIds }))
      + sum(await netLines({ after: addDays(fy, -1), upTo: asOf, createdAfter: a.at, accounts: plIds }));
    return { as_of: asOf, fiscal_year_start: fy, amount: -net, partial: false };
  }
  const from = [fy, backfillFrom()].sort().at(-1);
  const net = sum(await netLines({ after: addDays(from, -1), upTo: asOf, accounts: plIds }));
  return { as_of: asOf, fiscal_year_start: fy, amount: -net, partial: fy < backfillFrom() };
}

const ASSETS = ['cash', 'ar', 'inventory', 'asset'];
const LIABILITIES = ['ap', 'liability'];

// Prior years' profit that Fulfil never closed to retained earnings. Fulfil's balance-sheet accounts carry every year's
// activity, but income-statement accounts only the current year's, and the closing entries that would move each
// year's profit into equity were never posted. So assets ≠ liabilities + equity + current-year earnings, and the
// difference is exactly the unclosed profit. It is shown as its own equity line (natural sign: credit = profit), and is
// 0 once the years are closed in Fulfil. Pure, for the tests.
export function closeBalanceSheet(byCategory) {
  const sumOf = (cs) => cs.reduce((t, c) => t + (byCategory[c] || 0), 0);
  const assets = sumOf(ASSETS);
  const liabilities = sumOf(LIABILITIES);
  const booked = (byCategory.equity || 0) + (byCategory.current_year_earnings || 0);
  const r2 = (v) => Math.round(v * 100) / 100;
  const prior = r2(assets - liabilities - booked);
  return { total_assets: r2(assets), total_liabilities: r2(liabilities), prior_year_earnings_unclosed: prior === 0 ? 0 : prior, total_equity: r2(booked + prior) };
}

// Fiscal years before `fy` that aren't closed in Fulfil (the reporting company's).
async function unclosedYears(fy) {
  const r = await query(`SELECT name, start_date, end_date FROM valley.fiscalyear
    WHERE end_date < $1 AND coalesce(state, '') NOT IN ('close', 'closed', 'locked')
      AND ((SELECT company_id FROM valley.scope WHERE id = 1) IS NULL OR company_id IS NULL OR company_id = (SELECT company_id FROM valley.scope WHERE id = 1))
    ORDER BY start_date`, [fy]);
  return r.rows.map((x) => x.name || String(x.start_date).slice(0, 4));
}

// Balance (natural sign) per category on a date. With { earnings: true } the balance sheet also gets
// current_year_earnings and prior_year_earnings_unclosed (both part of equity), so it balances.
export async function categoryBalances(asOf, { earnings = false } = {}) {
  const [cats, b] = await Promise.all([accountCategories(), balancesOn(asOf)]);
  const out = {};
  for (const [id, v] of b.balances) {
    const c = cats.get(id)?.category || 'asset';
    if (c === 'ignore' || PL.includes(c)) continue;
    out[c] = (out[c] || 0) + natural(c, v);
  }
  const head = { as_of: asOf, partial: b.partial, ...(b.no_data ? { no_data: true } : {}) };
  if (!earnings || b.no_data) return { ...head, by_category: out };
  const e = await currentYearEarnings(asOf, cats);
  out.current_year_earnings = e.amount;
  const closed = closeBalanceSheet(out);
  out.prior_year_earnings_unclosed = closed.prior_year_earnings_unclosed;
  const years = closed.prior_year_earnings_unclosed ? await unclosedYears(e.fiscal_year_start) : [];
  return {
    ...head, partial: b.partial || e.partial, fiscal_year_start: e.fiscal_year_start, by_category: out, totals: closed,
    ...(closed.prior_year_earnings_unclosed ? {
      unclosed_years: years,
      unclosed_note: `"Prior-year earnings not closed to retained earnings" is there because ${years.length ? `Valley's fiscal year${years.length > 1 ? 's' : ''} ${years.length > 1 ? `${years[0]} to ${years.at(-1)}` : years[0]} ${years.length > 1 ? "haven't" : "hasn't"}` : "earlier fiscal years haven't"} been closed in Fulfil, so their profit was never moved to retained earnings. The accountant should close them in Fulfil; the line then drops to $0.`,
    } : {}),
  };
}

// Month-end balances for some categories, for trend lines (one query per month; at most ~13 months). Months that end
// before the synced history have no data (null), rather than a made-up flat line.
export async function monthEndSeries(categories, months) {
  const out = [];
  for (const m of months) {
    const end = m.end;
    const cb = await categoryBalances(end);
    if (cb.no_data) out.push({ month: m.month, as_of: end, no_data: true, ...Object.fromEntries(categories.map((c) => [c, null])) });
    else out.push({ month: m.month, as_of: end, partial: cb.partial, ...Object.fromEntries(categories.map((c) => [c, cb.by_category[c] || 0])) });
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
