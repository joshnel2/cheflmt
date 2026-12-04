// What is synced from Fulfil (Valley Food Storage) and how each record becomes a row in Postgres (schema "valley").
//
// Each spec lists the Fulfil model, the fields to request, and the column each field lands in. Fields the instance
// doesn't have are found on the first run and skipped (see sync.js), and "optional" models that don't exist on the
// instance are marked unavailable instead of failing the sync. Only fields the portal uses are fetched: no
// addresses, emails or phone numbers.
//
// Column kinds:
//   text, int (many2one id), num (Decimal), date, ts (datetime), bool, ids (one2many/many2many id list), ref (reference "model,id")
//   enc  - sensitive text, sealed with FINANCE_ENCRYPTION_KEY (bytea)

export const BACKFILL_FROM_DEFAULT = '2026-07-01';

const OPEN_SALE = ['confirmed', 'processing'];
const OPEN_PURCHASE = ['confirmed', 'processing'];
const OPEN_INVOICE = ['validated', 'posted', 'waiting'];
const CLOSED_SHIPMENT = ['done', 'cancel', 'cancelled'];

const d = (v) => ({ __date: v }); // a date value inside a domain (encoded by the client)

// c(column, kind, field?) — field defaults to the column name.
const c = (col, kind, field = col) => ({ col, kind, field });

export const MODELS = [
  // ---------------------------------------------------------------- reference data (full sync)
  { key: 'company', model: 'company.company', table: 'company', ref: true,
    cols: [c('party_id', 'int', 'party'), c('currency_id', 'int', 'currency')] },
  { key: 'currency', model: 'currency.currency', table: 'currency', ref: true,
    cols: [c('code', 'text'), c('name', 'text')] },
  { key: 'party', model: 'party.party', table: 'party', ref: true,
    cols: [c('name_enc', 'enc', 'name'), c('code', 'text'), c('active', 'bool')] },
  { key: 'product_category', model: 'product.category', table: 'product_category', ref: true, optional: true,
    cols: [c('name', 'text'), c('parent_id', 'int', 'parent')] },
  { key: 'uom', model: 'product.uom', table: 'uom', ref: true, optional: true,
    cols: [c('name', 'text'), c('symbol', 'text')] },
  { key: 'product', model: 'product.product', table: 'product', ref: true,
    cols: [c('code', 'text'), c('name', 'text'), c('type', 'text'), c('active', 'bool'), c('cost_price', 'num'), c('list_price', 'num'),
      c('uom_id', 'int', 'default_uom'), c('template_id', 'int', 'template'), c('category_ids', 'ids', 'categories')],
    index: ['code'] },
  { key: 'location', model: 'stock.location', table: 'location', ref: true,
    cols: [c('name', 'text'), c('code', 'text'), c('type', 'text'), c('parent_id', 'int', 'parent'), c('active', 'bool')] },
  { key: 'sale_channel', model: 'sale.channel', table: 'sale_channel', ref: true, optional: true,
    cols: [c('name', 'text'), c('code', 'text'), c('source', 'text')] },
  { key: 'account_type', model: 'account.account.type', table: 'account_type', ref: true, optional: true,
    cols: [c('name', 'text'), c('statement', 'text'), c('receivable', 'bool'), c('payable', 'bool'), c('revenue', 'bool'), c('expense', 'bool'), c('stock', 'bool')] },
  { key: 'account', model: 'account.account', table: 'account', ref: true,
    cols: [c('code', 'text'), c('name', 'text'), c('kind', 'text'), c('type_id', 'int', 'type'), c('parent_id', 'int', 'parent'), c('active', 'bool'),
      c('company_id', 'int', 'company')],
    index: ['code', 'company_id'] },
  { key: 'journal', model: 'account.journal', table: 'journal', ref: true, optional: true,
    cols: [c('name', 'text'), c('code', 'text'), c('type', 'text')] },
  { key: 'fiscalyear', model: 'account.fiscalyear', table: 'fiscalyear', ref: true,
    cols: [c('name', 'text'), c('start_date', 'date'), c('end_date', 'date'), c('state', 'text'), c('company_id', 'int', 'company')] },
  { key: 'period', model: 'account.period', table: 'period', ref: true,
    cols: [c('name', 'text'), c('start_date', 'date'), c('end_date', 'date'), c('fiscalyear_id', 'int', 'fiscalyear'), c('state', 'text'), c('type', 'text')] },
  { key: 'budget', model: 'account.budget', table: 'budget', ref: true, optional: true, keepRaw: true,
    cols: [c('name', 'text'), c('fiscalyear_id', 'int', 'fiscalyear'), c('start_date', 'date'), c('end_date', 'date')] },
  { key: 'budget_line', model: 'account.budget.line', table: 'budget_line', ref: true, optional: true, keepRaw: true,
    cols: [c('budget_id', 'int', 'budget'), c('account_id', 'int', 'account'), c('name', 'text'), c('amount', 'num')] },

  // ---------------------------------------------------------------- sales
  { key: 'sale', model: 'sale.sale', table: 'sale',
    cols: [c('number', 'text'), c('reference_enc', 'enc', 'reference'), c('party_id', 'int', 'party'), c('sale_date', 'date'), c('state', 'text'),
      c('channel_id', 'int', 'channel'), c('warehouse_id', 'int', 'warehouse'), c('currency_id', 'int', 'currency'),
      c('untaxed_amount', 'num'), c('tax_amount', 'num'), c('total_amount', 'num'), c('invoice_state', 'text'), c('shipment_state', 'text'),
      c('company_id', 'int', 'company')],
    backfill: (from) => [['OR', ['sale_date', '>=', d(from)], ['state', 'in', OPEN_SALE]]],
    reconcile: { field: 'sale_date', column: 'sale_date' },
    children: [{ table: 'sale_line', fk: 'sale_id' }],
    index: ['party_id', 'sale_date', 'state'] },
  { key: 'sale_line', model: 'sale.line', table: 'sale_line',
    cols: [c('sale_id', 'int', 'sale'), c('product_id', 'int', 'product'), c('description_enc', 'enc', 'description'), c('type', 'text'),
      c('quantity', 'num'), c('unit_price', 'num'), c('amount', 'num')],
    backfill: (from) => [['OR', ['sale.sale_date', '>=', d(from)], ['sale.state', 'in', OPEN_SALE]]],
    reconcile: { field: 'sale.sale_date', localWhere: 'sale_id IN (SELECT id FROM valley.sale WHERE sale_date >= $1)' },
    index: ['sale_id', 'product_id'] },

  // ---------------------------------------------------------------- shipments and stock
  { key: 'shipment_out', model: 'stock.shipment.out', table: 'shipment_out',
    cols: [c('number', 'text'), c('party_id', 'int', 'customer'), c('state', 'text'), c('planned_date', 'date'), c('effective_date', 'date'), c('warehouse_id', 'int', 'warehouse')],
    backfill: (from) => [['OR', ['effective_date', '>=', d(from)], ['planned_date', '>=', d(from)], ['state', 'not in', CLOSED_SHIPMENT]]],
    reconcile: { field: 'planned_date', column: 'planned_date' },
    index: ['party_id', 'effective_date', 'state'] },
  { key: 'shipment_return', model: 'stock.shipment.out.return', table: 'shipment_return', optional: true,
    cols: [c('number', 'text'), c('party_id', 'int', 'customer'), c('state', 'text'), c('planned_date', 'date'), c('effective_date', 'date'), c('warehouse_id', 'int', 'warehouse')],
    backfill: (from) => [['OR', ['effective_date', '>=', d(from)], ['planned_date', '>=', d(from)], ['state', 'not in', CLOSED_SHIPMENT]]],
    index: ['party_id', 'effective_date'] },
  { key: 'shipment_in', model: 'stock.shipment.in', table: 'shipment_in',
    cols: [c('number', 'text'), c('party_id', 'int', 'supplier'), c('state', 'text'), c('planned_date', 'date'), c('effective_date', 'date'), c('warehouse_id', 'int', 'warehouse')],
    backfill: (from) => [['OR', ['effective_date', '>=', d(from)], ['planned_date', '>=', d(from)], ['state', 'not in', CLOSED_SHIPMENT]]],
    reconcile: { field: 'planned_date', column: 'planned_date' },
    index: ['party_id', 'effective_date', 'state'] },
  { key: 'stock_move', model: 'stock.move', table: 'stock_move',
    cols: [c('product_id', 'int', 'product'), c('quantity', 'num'), c('from_location_id', 'int', 'from_location'), c('to_location_id', 'int', 'to_location'),
      c('planned_date', 'date'), c('effective_date', 'date'), c('state', 'text'), c('unit_price', 'num'), c('cost_price', 'num'),
      c('shipment', 'ref'), c('origin', 'ref')],
    backfill: (from) => [['OR', ['effective_date', '>=', d(from)], ['planned_date', '>=', d(from)]]],
    reconcile: { field: 'effective_date', column: 'effective_date' },
    index: ['product_id', 'effective_date'] },

  // ---------------------------------------------------------------- purchasing
  { key: 'purchase', model: 'purchase.purchase', table: 'purchase',
    cols: [c('number', 'text'), c('reference_enc', 'enc', 'reference'), c('party_id', 'int', 'party'), c('purchase_date', 'date'), c('state', 'text'),
      c('warehouse_id', 'int', 'warehouse'), c('currency_id', 'int', 'currency'), c('untaxed_amount', 'num'), c('tax_amount', 'num'), c('total_amount', 'num'),
      c('invoice_state', 'text'), c('shipment_state', 'text'), c('company_id', 'int', 'company')],
    backfill: (from) => [['OR', ['purchase_date', '>=', d(from)], ['state', 'in', OPEN_PURCHASE]]],
    reconcile: { field: 'purchase_date', column: 'purchase_date' },
    children: [{ table: 'purchase_line', fk: 'purchase_id' }],
    index: ['party_id', 'purchase_date', 'state'] },
  { key: 'purchase_line', model: 'purchase.line', table: 'purchase_line',
    cols: [c('purchase_id', 'int', 'purchase'), c('product_id', 'int', 'product'), c('description_enc', 'enc', 'description'), c('type', 'text'),
      c('quantity', 'num'), c('unit_price', 'num'), c('amount', 'num'), c('delivery_date', 'date')],
    backfill: (from) => [['OR', ['purchase.purchase_date', '>=', d(from)], ['purchase.state', 'in', OPEN_PURCHASE]]],
    reconcile: { field: 'purchase.purchase_date', localWhere: 'purchase_id IN (SELECT id FROM valley.purchase WHERE purchase_date >= $1)' },
    index: ['purchase_id', 'product_id'] },

  // ---------------------------------------------------------------- receivables and payables
  { key: 'invoice', model: 'account.invoice', table: 'invoice',
    cols: [c('number', 'text'), c('reference_enc', 'enc', 'reference'), c('type', 'text'), c('party_id', 'int', 'party'), c('invoice_date', 'date'),
      c('accounting_date', 'date'), c('due_date', 'date'), c('state', 'text'), c('currency_id', 'int', 'currency'),
      c('untaxed_amount', 'num'), c('tax_amount', 'num'), c('total_amount', 'num'), c('amount_to_pay', 'num'),
      // Probed: instances differ in which open-amount and due-date fields they expose (missing ones are skipped).
      c('amount_to_pay_today', 'num'), c('balance', 'num'), c('residual', 'num'), c('untaxed_amount_to_pay', 'num'), c('payment_term_date', 'date'),
      c('move_id', 'int', 'move'), c('company_id', 'int', 'company')],
    backfill: (from) => [['OR', ['invoice_date', '>=', d(from)], ['state', 'in', OPEN_INVOICE]]],
    reconcile: { field: 'invoice_date', column: 'invoice_date' },
    children: [{ table: 'invoice_line', fk: 'invoice_id' }],
    index: ['party_id', 'invoice_date', 'state', 'type', 'move_id'] },
  { key: 'invoice_line', model: 'account.invoice.line', table: 'invoice_line',
    cols: [c('invoice_id', 'int', 'invoice'), c('product_id', 'int', 'product'), c('account_id', 'int', 'account'), c('description_enc', 'enc', 'description'),
      c('type', 'text'), c('quantity', 'num'), c('unit_price', 'num'), c('amount', 'num'), c('origin', 'ref')],
    backfill: (from) => [['OR', ['invoice.invoice_date', '>=', d(from)], ['invoice.state', 'in', OPEN_INVOICE]]],
    reconcile: { field: 'invoice.invoice_date', localWhere: 'invoice_id IN (SELECT id FROM valley.invoice WHERE invoice_date >= $1)' },
    index: ['invoice_id', 'product_id'] },
  { key: 'payment', model: 'account.payment', table: 'payment', optional: true,
    cols: [c('kind', 'text'), c('party_id', 'int', 'party'), c('amount', 'num'), c('date', 'date'), c('state', 'text'), c('journal_id', 'int', 'journal')],
    backfill: (from) => [['date', '>=', d(from)]],
    reconcile: { field: 'date', column: 'date' },
    index: ['party_id', 'date'] },

  // ---------------------------------------------------------------- banking
  { key: 'statement', model: 'account.statement', table: 'statement', optional: true,
    cols: [c('name', 'text'), c('journal_id', 'int', 'journal'), c('date', 'date'), c('start_balance', 'num'), c('end_balance', 'num'), c('state', 'text')],
    backfill: (from) => [['OR', ['date', '>=', d(from)], ['state', 'not in', ['posted', 'validated', 'cancel', 'cancelled']]]],
    index: ['journal_id', 'date'] },
  { key: 'statement_line', model: 'account.statement.line', table: 'statement_line', optional: true,
    cols: [c('statement_id', 'int', 'statement'), c('date', 'date'), c('amount', 'num'), c('party_id', 'int', 'party'), c('account_id', 'int', 'account'),
      c('description_enc', 'enc', 'description')],
    backfill: (from) => [['date', '>=', d(from)]],
    index: ['statement_id', 'date'] },

  // ---------------------------------------------------------------- ledger
  { key: 'move', model: 'account.move', table: 'move',
    cols: [c('number', 'text'), c('date', 'date'), c('period_id', 'int', 'period'), c('journal_id', 'int', 'journal'), c('state', 'text'), c('origin', 'ref'),
      c('company_id', 'int', 'company')],
    backfill: (from) => [['date', '>=', d(from)]],
    reconcile: { field: 'date', column: 'date' },
    children: [{ table: 'move_line', fk: 'move_id' }],
    index: ['date', 'journal_id'] },
  { key: 'move_line', model: 'account.move.line', table: 'move_line',
    cols: [c('move_id', 'int', 'move'), c('account_id', 'int', 'account'), c('party_id', 'int', 'party'), c('date', 'date'),
      c('debit', 'num'), c('credit', 'num'), c('maturity_date', 'date'), c('reconciliation_id', 'int', 'reconciliation'), c('state', 'text'),
      c('description_enc', 'enc', 'description'), c('company_id', 'int', 'company')],
    // Some versions only search the date through the move.
    backfill: (from) => [[['date', '>=', d(from)]], [['move.date', '>=', d(from)]]],
    multiDomain: true,
    reconcile: { field: 'move.date', localWhere: 'coalesce(date, (SELECT m.date FROM valley.move m WHERE m.id = move_id)) >= $1' },
    index: ['account_id', 'date', 'party_id', 'move_id'] },
];

export const BY_KEY = new Map(MODELS.map((m) => [m.key, m]));

// Alternative backfill domains for a model (the first that the instance accepts is used).
export function backfillDomains(spec, from) {
  if (!spec.backfill) return [[]];
  const b = spec.backfill(from);
  return spec.multiDomain ? b : [b];
}

export const fieldsOf = (spec) => [...new Set(spec.cols.map((x) => x.field))];

const SQL_TYPE = { text: 'text', int: 'bigint', num: 'numeric', date: 'date', ts: 'timestamptz', bool: 'boolean', ids: 'bigint[]', ref: 'text', enc: 'bytea' };
export const sqlType = (kind) => SQL_TYPE[kind];
