// Postgres schema "valley". Tables for Fulfil models are generated from models.js (created if missing, new columns
// added), so adding a field there is enough. Control, snapshot and mapping tables are fixed migrations below.
import { MODELS, sqlType } from './models.js';

export const MIGRATIONS = [
  {
    id: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS valley.sync_state (
        model text PRIMARY KEY,
        phase text NOT NULL DEFAULT 'backfill',          -- backfill | incremental | unavailable
        backfill_from date,
        backfill_started_at timestamptz,
        backfill_last_id bigint NOT NULL DEFAULT 0,
        domain_variant integer NOT NULL DEFAULT 0,
        cursor timestamptz,                              -- newest create/write date seen
        pass_threshold timestamptz,                      -- an incremental pass in progress
        pass_last_id bigint NOT NULL DEFAULT 0,
        pass_max_ts timestamptz,
        fields_checked boolean NOT NULL DEFAULT false,
        invalid_fields text[] NOT NULL DEFAULT '{}',
        rows_total bigint NOT NULL DEFAULT 0,
        last_run_at timestamptz,
        last_success_at timestamptz,
        last_error text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS valley.sync_run (
        id bigserial PRIMARY KEY,
        job text NOT NULL,
        started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz,
        ok boolean,
        stats jsonb NOT NULL DEFAULT '{}',
        error text
      );
      CREATE INDEX IF NOT EXISTS sync_run_started ON valley.sync_run (started_at DESC);
      CREATE TABLE IF NOT EXISTS valley.sync_lease (
        name text PRIMARY KEY,
        holder text NOT NULL,
        expires_at timestamptz NOT NULL
      );
      -- Balances as Fulfil reports them on a date (opening balances for the backfill, then daily).
      CREATE TABLE IF NOT EXISTS valley.account_balance (
        account_id bigint NOT NULL,
        as_of date NOT NULL,
        debit numeric, credit numeric, balance numeric,
        synced_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (account_id, as_of)
      );
      -- Daily on-hand quantity and value per warehouse and product.
      CREATE TABLE IF NOT EXISTS valley.inventory_snapshot (
        as_of date NOT NULL,
        location_id bigint NOT NULL,
        product_id bigint NOT NULL,
        quantity numeric NOT NULL,
        unit_cost numeric,
        value numeric,
        PRIMARY KEY (as_of, location_id, product_id)
      );
      -- Daily AR (side 'out') and AP (side 'in') aging per party, from open invoices.
      CREATE TABLE IF NOT EXISTS valley.aging_snapshot (
        as_of date NOT NULL,
        side text NOT NULL,
        party_id bigint NOT NULL,
        current numeric NOT NULL DEFAULT 0,
        d1_30 numeric NOT NULL DEFAULT 0,
        d31_60 numeric NOT NULL DEFAULT 0,
        d61_90 numeric NOT NULL DEFAULT 0,
        d90_plus numeric NOT NULL DEFAULT 0,
        total numeric NOT NULL DEFAULT 0,
        PRIMARY KEY (as_of, side, party_id)
      );
      -- Which ledger accounts are cash, AR, AP, inventory, revenue, COGS... (filled in from Admin later).
      CREATE TABLE IF NOT EXISTS valley.gl_account_map (
        account_id bigint PRIMARY KEY,
        category text NOT NULL CHECK (category IN ('cash','ar','ap','inventory','revenue','contra_revenue','cogs','opex','other_income','other_expense','equity','liability','asset','ignore')),
        updated_by text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
];

// One CREATE TABLE per Fulfil model, plus ADD COLUMN for any column added to models.js later.
export function modelTableStatements() {
  const out = [];
  for (const m of MODELS) {
    const t = `valley.${m.table}`;
    out.push(`CREATE TABLE IF NOT EXISTS ${t} (id bigint PRIMARY KEY, create_date timestamptz, write_date timestamptz, synced_at timestamptz NOT NULL DEFAULT now())`);
    for (const col of m.cols) out.push(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${col.col} ${sqlType(col.kind)}`);
    if (m.keepRaw) out.push(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS raw_enc bytea`);
    for (const ix of m.index || []) out.push(`CREATE INDEX IF NOT EXISTS ${m.table}_${ix} ON ${t} (${ix})`);
  }
  // Which fields each model was last fetched with (a field that starts working again triggers a re-backfill).
  out.push('ALTER TABLE valley.sync_state ADD COLUMN IF NOT EXISTS fields_synced text[]');
  // Fulfil holds several companies (Holdings, Valley, and the other operating companies). valley.scope names the one
  // the portal reports on (VALLEY_COMPANY_ID, or detected by name; see company.js). The v_* views keep only that
  // company's rows. A row's company is Fulfil's company field when it has one, else company_resolved, which
  // company.js derives (accounts from their chart tree or name, journal entries from their accounts, invoices from
  // their journal entry or line accounts, orders from their invoices). Rows with no known company are left out while a
  // company is in force (pages say how many).
  out.push(`CREATE TABLE IF NOT EXISTS valley.scope (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1), company_id bigint, updated_at timestamptz NOT NULL DEFAULT now())`);
  out.push('ALTER TABLE valley.scope ADD COLUMN IF NOT EXISTS resolved_sig text');
  out.push('ALTER TABLE valley.scope ADD COLUMN IF NOT EXISTS resolved_at timestamptz');
  out.push("ALTER TABLE valley.scope ADD COLUMN IF NOT EXISTS unresolved jsonb NOT NULL DEFAULT '{}'");
  for (const t of ['account', 'move', 'invoice', 'sale', 'purchase']) {
    out.push(`ALTER TABLE valley.${t} ADD COLUMN IF NOT EXISTS company_resolved bigint`);
    out.push(`CREATE INDEX IF NOT EXISTS ${t}_company_resolved ON valley.${t} (company_resolved)`);
  }
  // The invoice's journal entry: Fulfil's move field, else the entry whose origin is the invoice.
  out.push('ALTER TABLE valley.invoice ADD COLUMN IF NOT EXISTS move_resolved bigint');
  out.push('CREATE INDEX IF NOT EXISTS move_origin ON valley.move (origin)');
  out.push('DROP VIEW IF EXISTS valley.v_invoice_line, valley.v_invoice, valley.v_move_line, valley.v_account, valley.v_sale, valley.v_purchase');
  const SCOPE = '(SELECT company_id FROM valley.scope WHERE id = 1)';
  const inScope = (expr) => `(${SCOPE} IS NULL OR ${expr} = ${SCOPE})`;
  const co = (x) => `coalesce(${x}.company_id, ${x}.company_resolved)`;
  out.push(`CREATE VIEW valley.v_account AS SELECT a.* FROM valley.account a WHERE ${inScope(co('a'))}`);
  out.push(`CREATE VIEW valley.v_sale AS SELECT s.* FROM valley.sale s WHERE ${inScope(co('s'))}`);
  out.push(`CREATE VIEW valley.v_purchase AS SELECT p.* FROM valley.purchase p WHERE ${inScope(co('p'))}`);
  // A journal item belongs to its account's company (accounts are per company), or its own company field if Fulfil has one.
  out.push(`CREATE VIEW valley.v_move_line AS SELECT ml.* FROM valley.move_line ml LEFT JOIN valley.account a ON a.id = ml.account_id
    WHERE ${inScope(`coalesce(ml.company_id, ${co('a')})`)}`);
  // Invoices with the side (out = customer/AR, in = supplier/AP) and amounts signed so credit notes subtract.
  // Older Fulfil/Tryton versions use out_invoice/out_credit_note types with positive amounts.
  // Open amount (net_to_pay), by to_pay_basis:
  //   fulfil      - Fulfil's amount_to_pay (or residual) when the instance gives it;
  //   ledger      - the unreconciled receivable/payable lines of the invoice's journal entry;
  //   estimate    - a posted invoice from the last 12 months with neither: its full total (pages say "estimate");
  //   unverified  - an older posted invoice with neither: not counted as open; its total is unverified_to_pay instead;
  //   closed      - draft, paid or cancelled.
  // Due date: Fulfil's due date, else the earliest maturity date on the invoice's journal entry, else the invoice date.
  const inv = MODELS.find((m) => m.table === 'invoice').cols.map((x) => x.col).filter((x) => x !== 'due_date');
  out.push(`CREATE VIEW valley.v_invoice AS
    SELECT x.*,
      CASE x.to_pay_basis WHEN 'fulfil' THEN x.sign * x.fulfil_open WHEN 'ledger' THEN x.ledger_open
        WHEN 'estimate' THEN x.sign * coalesce(x.total_amount, 0) ELSE 0 END AS net_to_pay,
      (x.to_pay_basis = 'estimate') AS to_pay_estimated,
      CASE WHEN x.to_pay_basis = 'unverified' THEN x.sign * coalesce(x.total_amount, 0) ELSE 0 END AS unverified_to_pay
    FROM (
      SELECT i.id, i.create_date, i.write_date, i.synced_at, ${inv.map((c) => `i.${c}`).join(', ')}, i.company_resolved, i.move_resolved,
        coalesce(i.due_date, L.maturity, i.invoice_date) AS due_date,
        i.due_date AS fulfil_due_date,
        CASE WHEN i.type LIKE 'out%' THEN 'out' ELSE 'in' END AS side,
        CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END AS sign,
        (CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END) * coalesce(i.untaxed_amount, 0) AS net_untaxed,
        (CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END) * coalesce(i.total_amount, 0) AS net_total,
        coalesce(i.amount_to_pay, i.residual) AS fulfil_open,
        CASE WHEN i.type LIKE 'out%' THEN 1 ELSE -1 END * coalesce(L.open_debit, 0) AS ledger_open,
        CASE
          WHEN i.state IN ('draft', 'paid', 'cancel', 'cancelled') THEN 'closed'
          WHEN coalesce(i.amount_to_pay, i.residual) IS NOT NULL THEN 'fulfil'
          WHEN L.n > 0 THEN 'ledger'
          WHEN i.state <> 'posted' THEN 'closed'
          WHEN i.invoice_date >= (now() AT TIME ZONE 'America/New_York')::date - 365 THEN 'estimate'
          ELSE 'unverified' END AS to_pay_basis
      FROM valley.invoice i
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE a.kind IN ('receivable', 'payable') OR t.receivable OR t.payable OR ml.maturity_date IS NOT NULL) AS n,
          sum(coalesce(ml.debit, 0) - coalesce(ml.credit, 0)) FILTER (WHERE ml.reconciliation_id IS NULL
            AND (a.kind IN ('receivable', 'payable') OR t.receivable OR t.payable OR ml.maturity_date IS NOT NULL)) AS open_debit,
          min(ml.maturity_date) AS maturity
        FROM valley.move_line ml LEFT JOIN valley.account a ON a.id = ml.account_id LEFT JOIN valley.account_type t ON t.id = a.type_id
        WHERE ml.move_id = coalesce(i.move_id, i.move_resolved)) L ON true
      WHERE ${inScope(co('i'))}
    ) x`);
  out.push(`CREATE VIEW valley.v_invoice_line AS
    SELECT l.*, i.side, i.party_id, i.invoice_date, i.state AS invoice_state,
      i.sign * coalesce(l.amount, 0) AS net_amount, i.sign * coalesce(l.quantity, 0) AS net_quantity
    FROM valley.invoice_line l JOIN valley.v_invoice i ON i.id = l.invoice_id`);
  // Inventory counted once. The nightly snapshot asks Fulfil for each warehouse's stock, but Fulfil can ignore the
  // location filter and return company-wide stock for every warehouse. Each warehouse's result gets a fingerprint
  // (its product:quantity list); warehouses with identical results count once, so company totals are never multiplied.
  out.push('DROP VIEW IF EXISTS valley.v_inventory_status, valley.v_inventory_company, valley.v_inventory_location');
  out.push(`CREATE VIEW valley.v_inventory_location AS
    SELECT as_of, location_id, count(*)::int AS skus, coalesce(sum(quantity),0) AS quantity, coalesce(sum(value),0) AS value,
      md5(string_agg(product_id::text || ':' || coalesce(quantity,0)::text, ',' ORDER BY product_id)) AS fingerprint
    FROM valley.inventory_snapshot GROUP BY as_of, location_id`);
  out.push(`CREATE VIEW valley.v_inventory_company AS
    SELECT s.as_of, s.product_id, sum(s.quantity) AS quantity, max(s.unit_cost) AS unit_cost, sum(s.value) AS value
    FROM valley.inventory_snapshot s
    JOIN (SELECT DISTINCT ON (as_of, fingerprint) as_of, location_id FROM valley.v_inventory_location ORDER BY as_of, fingerprint, location_id) k
      ON k.as_of = s.as_of AND k.location_id = s.location_id
    GROUP BY s.as_of, s.product_id`);
  out.push(`CREATE VIEW valley.v_inventory_status AS
    SELECT as_of, count(*)::int AS locations, count(DISTINCT fingerprint)::int AS distinct_results,
      (count(*) > count(DISTINCT fingerprint)) AS duplicated
    FROM valley.v_inventory_location GROUP BY as_of`);
  return out;
}
