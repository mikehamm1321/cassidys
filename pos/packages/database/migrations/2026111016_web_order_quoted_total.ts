import { sql, type Kysely } from 'kysely';

/**
 * M8-T06a: what the website quoted the customer for a web order, kept beside the order's
 * contact so the POS can say "quoted $X, now $Y" when the shop's total has moved (a delivery
 * fee the customer did not pick, a price that changed). A number only; not personal data.
 */
// rollback-safe: one nullable column; the previous release never reads it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE ai_order_requests
      ADD COLUMN quoted_total_cents integer
      CHECK (quoted_total_cents IS NULL OR quoted_total_cents >= 0)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE ai_order_requests DROP COLUMN IF EXISTS quoted_total_cents`.execute(db);
}
