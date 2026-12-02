import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE orders ADD CONSTRAINT orders_customer_location_fk
    FOREIGN KEY(location_id,customer_id) REFERENCES customers(location_id,id)`.execute(db);
}
