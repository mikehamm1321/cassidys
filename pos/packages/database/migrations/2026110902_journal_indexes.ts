import { sql, type Kysely } from 'kysely';

/**
 * M9-T10: indexes for the daily sales journal, which reads, per business day, the order
 * revisions written in that day's window and the ledger entries of that business date.
 * Without them each day of an export scans both tables on the hub that is taking orders.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS order_revisions_by_created ON order_revisions (created_at);
    CREATE INDEX IF NOT EXISTS journal_by_business_date
      ON journal_transactions (location_id, business_date);
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS journal_by_business_date;
    DROP INDEX IF EXISTS order_revisions_by_created;
  `.execute(db);
}
