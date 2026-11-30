import { sql, type Kysely } from 'kysely';

/**
 * ADR-0020 (Q-127, owner 2026-11-29): actual ingredient usage brought in from ProfitPlus for
 * one period, beside the POS's theoretical usage, for the variance report. ProfitPlus keeps
 * the stock, counts and receipts (Q-13); this table holds only what a manager imported:
 * one row per ingredient for the period, in thousandths of an ounce, with a cost per pound
 * in cents when the file gave one.
 *
 * - One row per location, period (business dates, inclusive) and ingredient key.
 * - A new import for the same period replaces that period's rows in one transaction
 *   (`UsageReportStore.saveActuals`), with an audit entry; so does a removal. The rows of one
 *   import share a batch id.
 * - No money is worked out here: the variance is computed when the report is read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE usage_actuals (
      location_id uuid NOT NULL REFERENCES locations(id),
      period_from date NOT NULL,
      period_to date NOT NULL,
      ingredient_key text NOT NULL CHECK (length(ingredient_key) BETWEEN 1 AND 120),
      ingredient_name text NOT NULL CHECK (length(btrim(ingredient_name)) BETWEEN 1 AND 120),
      actual_milli_ounces bigint NOT NULL CHECK (actual_milli_ounces >= 0),
      cost_cents_per_lb bigint CHECK (cost_cents_per_lb IS NULL OR cost_cents_per_lb >= 0),
      source text NOT NULL CHECK (source IN ('CSV', 'TYPED')),
      imported_by_employee_id uuid,
      imported_at timestamptz NOT NULL,
      batch_id uuid NOT NULL,
      PRIMARY KEY (location_id, period_from, period_to, ingredient_key),
      CHECK (period_to >= period_from),
      FOREIGN KEY (location_id, imported_by_employee_id) REFERENCES employees(location_id, id)
    );
    CREATE INDEX usage_actuals_batch ON usage_actuals(batch_id);
  `.execute(db);
}

// Rolling back removes the table only while it is empty: once a manager has brought usage in,
// the rows are kept and the rollback refuses (the previous release never reads the table).
export async function down(db: Kysely<unknown>): Promise<void> {
  const held = await sql<{ n: string }>`SELECT count(*)::text AS n FROM usage_actuals`.execute(db);
  if (held.rows[0]?.n !== '0')
    throw new Error('Usage actuals rollback needs an explicit reviewed migration');
  await sql`DROP TABLE usage_actuals`.execute(db);
}
