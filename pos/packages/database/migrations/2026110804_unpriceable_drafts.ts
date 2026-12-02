import { sql, type Kysely } from 'kysely';

/** Expand incomplete draft representation; existing money/data is left unchanged. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE orders
    ALTER COLUMN subtotal_cents DROP NOT NULL,
    ALTER COLUMN discount_cents DROP NOT NULL,
    ALTER COLUMN fee_cents DROP NOT NULL,
    ALTER COLUMN tax_cents DROP NOT NULL,
    ALTER COLUMN total_cents DROP NOT NULL,
    ADD CONSTRAINT orders_price_completeness CHECK (
      (subtotal_cents IS NOT NULL AND discount_cents IS NOT NULL AND fee_cents IS NOT NULL AND tax_cents IS NOT NULL AND total_cents IS NOT NULL)
      OR (subtotal_cents IS NULL AND discount_cents IS NULL AND fee_cents IS NULL AND tax_cents IS NULL AND total_cents IS NULL
        AND fulfillment_status IN ('DRAFT', 'CANCELLED') AND payment_status = 'UNPAID' AND display_number IS NULL)
    )`.execute(db);
}
