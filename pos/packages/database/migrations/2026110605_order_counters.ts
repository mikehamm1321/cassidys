import type { Kysely } from 'kysely';

/**
 * Display-number counters (BLUEPRINT §8.2, §10.2 rule 3; M3-T04): one row per
 * location and business date, bumped under `SELECT … FOR UPDATE` inside the
 * submit transaction, so twelve terminals submitting at once get twelve
 * different numbers. Continuous numbering (Q-15) uses a fixed sentinel date.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('order_counters')
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('business_date', 'date', (c) => c.notNull())
    .addColumn('last_number', 'integer', (c) => c.notNull().defaultTo(0))
    .addPrimaryKeyConstraint('order_counters_pkey', ['location_id', 'business_date'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('order_counters').execute();
}
