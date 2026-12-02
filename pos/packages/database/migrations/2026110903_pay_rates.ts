import { sql, type Kysely } from 'kysely';

/**
 * M9-T09: hourly pay rates for the labor % report. A rate is history, not a field: each
 * change is a new row effective from a business date, so a past week's labor cost stays
 * what it was. Pay is private: only the owner gets PAY_RATES_MANAGE (to see and set
 * rates); managers see daily labor totals in the reports, never a person's rate.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE employee_pay_rates (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      employee_id uuid NOT NULL REFERENCES employees(id),
      hourly_cents integer NOT NULL CHECK (hourly_cents BETWEEN 0 AND 100000),
      effective_from date NOT NULL,
      set_by uuid NOT NULL REFERENCES employees(id),
      reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
      -- A correction for the same date is a newer row; the newest row for a date wins.
      created_at timestamptz NOT NULL
    );
    CREATE INDEX employee_pay_rates_by_location ON employee_pay_rates (location_id, employee_id);

    UPDATE roles SET permissions = permissions || '["PAY_RATES_MANAGE"]'::jsonb
      WHERE id = 'OWNER' AND NOT permissions @> '["PAY_RATES_MANAGE"]'::jsonb;
  `.execute(db);
}
export function down(): Promise<void> {
  throw new Error('Pay rate rollback needs an explicit reviewed migration');
}
