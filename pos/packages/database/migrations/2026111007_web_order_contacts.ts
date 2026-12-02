import { sql, type Kysely } from 'kysely';

/**
 * M8-T02: an order placed on the shop's website has a customer name and phone number, as an
 * AI phone order has a caller. They are kept in the same place, `ai_order_requests`, and out
 * of order notes and events, so the customer export, erasure and the retention sweep
 * (M10-T08) already cover them. A web order has no integration key: `key_id` may be empty.
 */
// rollback-safe: one column stops being required. The previous release only reads rows through the integration key that wrote them, so it never sees a row without one, and it still writes a key on every row of its own.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE ai_order_requests ALTER COLUMN key_id DROP NOT NULL;
  `.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {
  // Rows written meanwhile have no key and hold customer contact the privacy tools must
  // keep finding: the column stays optional.
  await Promise.resolve();
}
