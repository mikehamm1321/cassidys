import { sql, type Kysely } from 'kysely';

/**
 * Wave 11 (w46, Q-67 item 4): ounces of each ingredient per pizza and size, loaded from the
 * owner's recipe file by `hub:setup recipes`. Thousandths of an ounce, integers. The file's
 * cost columns are never stored.
 */
// rollback-safe: a new table nothing else reads; the previous release ignores it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('recipe_portions')
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('recipe_key', 'text', (c) => c.notNull())
    .addColumn('ingredient_key', 'text', (c) => c.notNull())
    .addColumn('size_key', 'text', (c) => c.notNull())
    .addColumn('position', 'integer', (c) => c.notNull())
    .addColumn('milli_ounces', 'integer', (c) => c.notNull().check(sql`milli_ounces > 0`))
    .addPrimaryKeyConstraint('recipe_portions_pkey', [
      'location_id',
      'recipe_key',
      'ingredient_key',
      'size_key',
    ])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('recipe_portions').execute();
}
