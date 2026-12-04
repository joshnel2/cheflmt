// Valley Food Storage MCP tools: read-only, and only listed for / callable by accounts with finance access
// (admins, people granted "finance", and the read-only agent accounts). Gating happens in src/tools.js and src/mcp.js.
import * as q from './queries.js';
import * as an from './analysis.js';
import { exceptions } from './exceptions.js';
import * as rec from './records.js';
import { page, SECTIONS } from './pages.js';

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const date = (d) => ({ type: 'string', description: `${d} (YYYY-MM-DD). Defaults to the last five months through today.` });
const int = (description) => ({ type: 'integer', description });

const V = 'Valley Food Storage (from Fulfil, its system of record).';

export const FINANCE_TOOLS = [
  {
    name: 'valley_data_status',
    description: `How fresh the ${V} data is: when each part last synced, and whether the first sync is still running. Check this when numbers look off.`,
    input_schema: obj({}),
    run: () => q.dataStatus(),
  },
  {
    name: 'valley_overview',
    description: `Headline numbers for ${V}: invoiced revenue, orders booked and purchases for a period (from/to, compared with the equal-length period before it) or a month (default: this month to date vs the prior month), plus open AR (and over 60 days), open AP (and due within 7 days), inventory value, open orders and shipped-but-not-invoiced as of today.`,
    input_schema: obj({ month: { type: 'string', description: 'YYYY-MM. Default: the current month.' }, from: date('Start date (instead of month)'), to: date('End date (instead of month)') }),
    run: (u, a) => q.overview(a),
  },
  {
    name: 'valley_sales',
    description: `Sales for ${V}: orders booked and invoiced revenue (before tax, credit notes subtracted) grouped by month, week, customer, product or channel. Filter to one customer or product with their ids.`,
    input_schema: obj({
      from: date('Start date'), to: date('End date'),
      group_by: { type: 'string', enum: ['month', 'week', 'customer', 'product', 'channel'], description: 'Default month.' },
      customer_id: int('Only this customer (id from valley_customers).'),
      product_id: int('Only this product (id from valley_sales by product or valley_inventory).'),
      limit: int('Max rows (default 25, max 200).'),
    }),
    run: (u, a) => q.sales(a),
  },
  {
    name: 'valley_open_orders',
    description: `Open sales orders for ${V} (confirmed or processing): count, value, split by shipment state, and the largest with days open.`,
    input_schema: obj({ limit: int('How many of the largest to list (default 15).') }),
    run: (u, a) => q.openOrders(a),
  },
  {
    name: 'valley_receivables',
    description: `Accounts receivable for ${V}: aging buckets, DSO, amounts coming due and the customers owing the most (as of today). With from/to, also what was invoiced in that period and how much of it is still open.`,
    input_schema: obj({ limit: int('How many customers to list (default 15).'), from: date('Period start (optional)'), to: date('Period end (optional)') }),
    run: (u, a) => q.receivables(a),
  },
  {
    name: 'valley_payables',
    description: `Accounts payable for ${V}: aging buckets, what is due in the next 7 and 8-14 days and the suppliers owed the most (as of today). With from/to, also what was billed in that period and how much is still unpaid.`,
    input_schema: obj({ limit: int('How many suppliers to list (default 15).'), from: date('Period start (optional)'), to: date('Period end (optional)') }),
    run: (u, a) => q.payables(a),
  },
  {
    name: 'valley_purchasing',
    description: `Purchasing and receiving for ${V}: purchase orders by month, open POs, top suppliers, receipts by month and late receipts.`,
    input_schema: obj({ from: date('Start date'), to: date('End date'), limit: int('Rows per list (default 15).') }),
    run: (u, a) => q.purchasing(a),
  },
  {
    name: 'valley_inventory',
    description: `Inventory for ${V} from the latest nightly snapshot: company total value and quantity (counted once), value by warehouse when Fulfil reports real per-warehouse stock (per_warehouse says whether it does), top products by value with days of supply. Search by SKU or product name.`,
    input_schema: obj({ query: { type: 'string', description: 'SKU or product name contains…' }, location_id: int('Only this warehouse.'), limit: int('Products to list (default 20).') }),
    run: (u, a) => q.inventory(a),
  },
  {
    name: 'valley_customers',
    description: `Find ${V} customers by name, or list the top customers: invoiced revenue and orders in the period, open receivable, last order date. Returns customer_id for the other tools.`,
    input_schema: obj({ query: { type: 'string', description: 'Name contains… (omit for the top customers).' }, from: date('Start date'), to: date('End date'), limit: int('Max customers (default 20).') }),
    run: (u, a) => q.customers(a),
  },
  {
    name: 'valley_customer',
    description: `One ${V} customer in detail: monthly orders and invoiced revenue, top products, open orders and open invoices with days past due.`,
    input_schema: obj({ customer_id: int('From valley_customers.'), from: date('Start date'), to: date('End date') }, ['customer_id']),
    run: (u, a) => q.customer(a),
  },
  {
    name: 'valley_ledger',
    description: `${V} general ledger: posted debits and credits by account (or by account and month), with totals by category (revenue, expense, AR, AP, inventory). Filter by account code prefix.`,
    input_schema: obj({ from: date('Start date'), to: date('End date'), group_by: { type: 'string', enum: ['account', 'month'] }, account_code: { type: 'string', description: 'Account code starts with…' } }),
    run: (u, a) => q.ledger(a),
  },
  {
    name: 'valley_margin',
    description: `Gross margin and COGS for ${V} by month (ledger basis when COGS accounts exist, otherwise an estimate from shipment cost), plus the products and customers with the most revenue and the thinnest margins.`,
    input_schema: obj({ from: date('Start date'), to: date('End date'), limit: int('Rows per list (default 15).') }),
    run: (u, a) => an.margin(a),
  },
  {
    name: 'valley_cash_forecast',
    description: `Cash for ${V}: today's bank balances, cash at the start and end of the period, weekly cash in/out across the period, month-end cash, and a 13-week forecast from open receivables, payables, sales and purchase orders (assumptions listed). Fulfil's journal has no bank, payroll or bill-payment entries, so cash movement is partial (journal_note). Pass other_weekly to override the weekly payroll/rent/other spending estimate.`,
    input_schema: obj({ from: date('Period start'), to: date('Period end'), other_weekly: { type: 'number', description: 'Weekly spending with no bill in Fulfil (default: average weekly operating expense of the last 8 weeks).' } }),
    run: (u, a) => an.cash(a),
  },
  {
    name: 'valley_budget',
    description: `Budget vs actual for ${V} from budgets entered in Fulfil: budget to date (prorated), actual, and variance by category and account.`,
    input_schema: obj({ as_of: { type: 'string', description: 'YYYY-MM-DD (default today).' } }),
    run: (u, a) => an.budget(a),
  },
  {
    name: 'valley_statements',
    description: `${V} income statement by month (revenue, COGS, gross profit, operating expenses, net income), the balance sheet by category at the period end (with current-year earnings), and checks that receivables, payables and inventory agree with the ledger.`,
    input_schema: obj({ from: date('Start date'), to: date('End date') }),
    run: (u, a) => an.statements(a),
  },
  {
    name: 'valley_needs_attention',
    description: `What needs attention at ${V} right now: overdue customers, bills due beyond cash, shipped-not-invoiced orders, late supplier shipments, margin drops, budget overruns, slow stock, a negative cash forecast, stale data.`,
    input_schema: obj({ limit: int('Max items (default 12).') }),
    run: async (u, a) => { await q.ready(); return { ...(await q.meta()), ...(await exceptions({ limit: q.lim(a.limit, 12, 50) })) }; },
  },
  {
    name: 'valley_orders',
    description: `${V} sales orders as records: number, customer, customer reference, date, state, shipping and invoicing state, amounts. Filter by status (open, booked, all), customer, product or dates; give a number to get that order with its lines.`,
    input_schema: obj({
      status: { type: 'string', enum: ['open', 'booked', 'all'], description: 'Default all (open orders ignore the date window unless one is given).' },
      number: { type: 'string', description: 'Exact order number, e.g. SO1234. Returns its lines.' },
      customer_id: int('Only this customer (id from valley_customers).'),
      product_id: int('Only orders containing this product.'),
      from: date('Order date from'), to: date('Order date to'), limit: int('Max orders (default 25, max 200).'),
    }),
    run: (u, a) => rec.orders(a),
  },
  {
    name: 'valley_invoices',
    description: `${V} invoices as records: customer invoices (receivables) or supplier bills (payables), with dates, due date, days past due, totals and open amount. Filter by status (open, posted, all), party, overdue or dates; give a number to get that invoice with its lines.`,
    input_schema: obj({
      side: { type: 'string', enum: ['customer', 'supplier'], description: 'customer = owed to Valley (default); supplier = bills Valley owes.' },
      status: { type: 'string', enum: ['open', 'posted', 'all'], description: 'Default open (not fully paid).' },
      number: { type: 'string', description: 'Exact invoice number. Returns its lines.' },
      party_id: int('Only this customer or supplier (customer_id from valley_customers, supplier_id from valley_suppliers).'),
      overdue_only: { type: 'boolean', description: 'Only invoices past their due date.' },
      from: date('Invoice date from'), to: date('Invoice date to'), limit: int('Max invoices (default 25, max 200).'),
    }),
    run: (u, a) => rec.invoices(a),
  },
  {
    name: 'valley_purchase_orders',
    description: `${V} purchase orders as records: number, supplier, date, state, receiving and invoicing state, amounts. Filter by status (open, all), supplier, product or dates; give a number to get that PO with its lines and delivery dates.`,
    input_schema: obj({
      status: { type: 'string', enum: ['open', 'all'], description: 'Default all (open POs ignore the date window unless one is given).' },
      number: { type: 'string', description: 'Exact PO number. Returns its lines.' },
      supplier_id: int('Only this supplier (id from valley_suppliers).'),
      product_id: int('Only POs containing this product.'),
      from: date('PO date from'), to: date('PO date to'), limit: int('Max POs (default 25, max 200).'),
    }),
    run: (u, a) => rec.purchaseOrders(a),
  },
  {
    name: 'valley_suppliers',
    description: `Find ${V} suppliers by name, or list the top suppliers: purchases ordered in the period, open payable, last PO date. Returns supplier_id for the other tools.`,
    input_schema: obj({ query: { type: 'string', description: 'Name contains… (omit for the top suppliers).' }, from: date('Start date'), to: date('End date'), limit: int('Max suppliers (default 20).') }),
    run: (u, a) => rec.suppliers(a),
  },
  {
    name: 'valley_dashboard_page',
    description: `Everything one Valley dashboard page shows, as data: ${SECTIONS.join(', ')}. Includes what the single-purpose tools leave out (collections list, shipped-not-invoiced, payables schedule, month-end balances, inventory turns and slow movers, purchase price changes, reconciliation).`,
    input_schema: obj({
      section: { type: 'string', enum: SECTIONS, description: 'Which page.' },
      from: date('Start date'), to: date('End date'),
      other_weekly: { type: 'number', description: 'cash only: weekly spending with no bill in Fulfil.' },
    }, ['section']),
    run: (u, a) => page(a.section, { from: a.from, to: a.to, ...(a.other_weekly !== undefined && a.other_weekly !== null ? { other_weekly: String(a.other_weekly) } : {}) }),
  },
].map((t) => ({ ...t, readOnly: true, finance: true }));
