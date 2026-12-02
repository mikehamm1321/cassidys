import { sql, type Kysely } from 'kysely';

/**
 * Orders, group D (BLUEPRINT §10, ADR-0005, M3-T01).
 *
 * - order_events: the append-only truth, one row per event, gapless `seq` per order.
 * - order_revisions: the snapshot (cart + quote + status) after each revise call;
 *   append-only, so finalized prices survive later menu changes (§4 principle 8).
 * - orders / order_lines / order_line_modifiers / order_adjustments: the relational
 *   read model of the CURRENT revision, rewritten in the same transaction.
 *
 * `orders.revision` is the optimistic lock: a revise with a stale expectedRevision
 * is refused (409). display_number / business_date are filled by M3-T04.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('orders')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('display_number', 'integer')
    .addColumn('business_date', 'date')
    .addColumn('channel', 'text', (c) => c.notNull())
    .addColumn('fulfillment_type', 'text', (c) => c.notNull())
    .addColumn('fulfillment_status', 'text', (c) => c.notNull())
    .addColumn('payment_status', 'text', (c) => c.notNull().defaultTo('UNPAID'))
    .addColumn('customer_id', 'uuid')
    .addColumn('scheduled_at', 'timestamptz')
    .addColumn('promised_at', 'timestamptz')
    .addColumn('revision', 'integer', (c) => c.notNull())
    .addColumn('menu_version_id', 'uuid', (c) => c.notNull().references('menu_versions.id'))
    .addColumn('subtotal_cents', 'bigint', (c) => c.notNull())
    .addColumn('discount_cents', 'bigint', (c) => c.notNull().check(sql`discount_cents >= 0`))
    .addColumn('fee_cents', 'bigint', (c) => c.notNull().check(sql`fee_cents >= 0`))
    .addColumn('tax_cents', 'bigint', (c) => c.notNull().check(sql`tax_cents >= 0`))
    .addColumn('total_cents', 'bigint', (c) => c.notNull().check(sql`total_cents >= 0`))
    .addColumn('created_device_id', 'text', (c) => c.notNull())
    .addColumn('created_employee_id', 'text')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull())
    .execute();
  await sql`
    CREATE UNIQUE INDEX orders_display_number_key
    ON orders (location_id, business_date, display_number)
    WHERE display_number IS NOT NULL;
  `.execute(db);
  await db.schema
    .createIndex('orders_open_idx')
    .on('orders')
    .columns(['location_id', 'fulfillment_status', 'updated_at desc'])
    .execute();

  await db.schema
    .createTable('order_revisions')
    .addColumn('order_id', 'uuid', (c) => c.notNull().references('orders.id'))
    .addColumn('revision', 'integer', (c) => c.notNull())
    .addColumn('snapshot', 'jsonb', (c) => c.notNull())
    .addColumn('device_id', 'text', (c) => c.notNull())
    .addColumn('employee_id', 'text')
    .addColumn('created_at', 'timestamptz', (c) => c.notNull())
    .addPrimaryKeyConstraint('order_revisions_pkey', ['order_id', 'revision'])
    .execute();
  await sql`
    CREATE TRIGGER order_revisions_append_only
    BEFORE UPDATE OR DELETE ON order_revisions
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);

  await db.schema
    .createTable('order_events')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('order_id', 'uuid', (c) => c.notNull().references('orders.id'))
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('revision', 'integer', (c) => c.notNull())
    .addColumn('seq', 'integer', (c) => c.notNull())
    .addColumn('type', 'text', (c) => c.notNull())
    .addColumn('payload', 'jsonb', (c) => c.notNull())
    .addColumn('device_id', 'text', (c) => c.notNull())
    .addColumn('employee_id', 'text')
    .addColumn('occurred_at', 'timestamptz', (c) => c.notNull())
    .addColumn('recorded_at', 'timestamptz', (c) => c.notNull())
    .addUniqueConstraint('order_events_order_seq_key', ['order_id', 'seq'])
    .execute();
  await db.schema
    .createIndex('order_events_location_recorded_idx')
    .on('order_events')
    .columns(['location_id', 'recorded_at'])
    .execute();
  await sql`
    CREATE TRIGGER order_events_append_only
    BEFORE UPDATE OR DELETE ON order_events
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);

  await db.schema
    .createTable('order_lines')
    .addColumn('order_id', 'uuid', (c) => c.notNull().references('orders.id'))
    .addColumn('line_id', 'text', (c) => c.notNull())
    .addColumn('sort', 'integer', (c) => c.notNull())
    .addColumn('menu_item_id', 'text', (c) => c.notNull())
    .addColumn('variant_id', 'text', (c) => c.notNull())
    .addColumn('name_snapshot', 'text', (c) => c.notNull())
    .addColumn('variant_name', 'text', (c) => c.notNull())
    .addColumn('quantity', 'integer', (c) => c.notNull().check(sql`quantity >= 1`))
    .addColumn('unit_cents', 'bigint', (c) => c.notNull())
    .addColumn('extended_cents', 'bigint', (c) => c.notNull())
    .addColumn('discount_cents', 'bigint', (c) => c.notNull().check(sql`discount_cents >= 0`))
    .addColumn('taxable_cents', 'bigint', (c) => c.notNull())
    .addColumn('tax_category_id', 'text', (c) => c.notNull())
    .addColumn('components', 'jsonb', (c) => c.notNull())
    .addColumn('kitchen', 'jsonb', (c) => c.notNull())
    .addColumn('note', 'text')
    .addPrimaryKeyConstraint('order_lines_pkey', ['order_id', 'line_id'])
    .execute();

  await db.schema
    .createTable('order_line_modifiers')
    .addColumn('order_id', 'uuid', (c) => c.notNull())
    .addColumn('line_id', 'text', (c) => c.notNull())
    .addColumn('seq', 'integer', (c) => c.notNull())
    .addColumn('modifier_id', 'text', (c) => c.notNull())
    .addColumn('name_snapshot', 'text', (c) => c.notNull())
    .addColumn('portion', 'text', (c) => c.notNull())
    .addColumn('action', 'text', (c) => c.notNull())
    .addColumn('price_delta_cents', 'bigint', (c) => c.notNull())
    .addPrimaryKeyConstraint('order_line_modifiers_pkey', ['order_id', 'line_id', 'seq'])
    .addForeignKeyConstraint(
      'order_line_modifiers_line_fkey',
      ['order_id', 'line_id'],
      'order_lines',
      ['order_id', 'line_id'],
      (cb) => cb.onDelete('cascade'),
    )
    .execute();

  await db.schema
    .createTable('order_adjustments')
    .addColumn('order_id', 'uuid', (c) => c.notNull().references('orders.id'))
    .addColumn('adjustment_id', 'text', (c) => c.notNull())
    .addColumn('kind', 'text', (c) => c.notNull())
    .addColumn('label', 'text', (c) => c.notNull())
    .addColumn('cents', 'bigint', (c) => c.notNull())
    .addColumn('line_ids', 'jsonb', (c) => c.notNull())
    .addColumn('requires_manager', 'boolean', (c) => c.notNull().defaultTo(false))
    .addPrimaryKeyConstraint('order_adjustments_pkey', ['order_id', 'adjustment_id'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('order_adjustments').execute();
  await db.schema.dropTable('order_line_modifiers').execute();
  await db.schema.dropTable('order_lines').execute();
  await db.schema.dropTable('order_events').execute();
  await db.schema.dropTable('order_revisions').execute();
  await db.schema.dropTable('orders').execute();
}
