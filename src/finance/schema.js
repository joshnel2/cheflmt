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
  out.push('DROP VIEW IF EXISTS valley.v_invoice_line, valley.v_invoice');
  // Invoices with the side (out = customer/AR, in = supplier/AP) and amounts signed so credit notes subtract.
  // Older Fulfil/Tryton versions use out_invoice/out_credit_note types with positive amounts.
  out.push(`CREATE VIEW valley.v_invoice AS
    SELECT i.*,
      CASE WHEN i.type LIKE 'out%' THEN 'out' ELSE 'in' END AS side,
      CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END AS sign,
      (CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END) * coalesce(i.untaxed_amount, 0) AS net_untaxed,
      (CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END) * coalesce(i.total_amount, 0) AS net_total,
      (CASE WHEN i.type LIKE '%credit_note' THEN -1 ELSE 1 END) * coalesce(i.amount_to_pay, 0) AS net_to_pay
    FROM valley.invoice i`);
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
