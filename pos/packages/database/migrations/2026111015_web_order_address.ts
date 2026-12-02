import { sql, type Kysely } from 'kysely';

/**
 * M8-T06a: a delivery ordered on the website comes with the address the customer typed. It
 * is kept with the order's other contact details (name and phone, in ai_order_requests),
 * never in the order's note or events, so that erasing a customer and the retention sweep
 * take it too. Staff read it on the web order and attach the customer and a saved address
 * themselves; the hub then checks the delivery area as for any delivery.
 */
// rollback-safe: one nullable column; the previous release never reads it. It also never
// clears it: when the code is rolled back, run `down` (or null the column) so typed addresses
// do not outlive erasure and the retention sweep.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE ai_order_requests
      ADD COLUMN caller_address jsonb
      CHECK (caller_address IS NULL OR jsonb_typeof(caller_address) = 'object')
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE ai_order_requests DROP COLUMN IF EXISTS caller_address`.execute(db);
}
