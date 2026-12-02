import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE INDEX orders_customer_history_idx ON orders(location_id, customer_id, created_at DESC, id DESC)
    WHERE customer_id IS NOT NULL AND display_number IS NOT NULL`.execute(db);
}
