import { sql, type Kysely } from 'kysely';

/**
 * Menu storage (ADR-0010, M2-T01): one editable draft per location and an
 * append-only log of published, immutable versions. The document shape is
 * validated by @cassidys/contracts MenuDocumentSchema before it is written.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('menu_drafts')
    .addColumn('location_id', 'uuid', (c) => c.primaryKey().references('locations.id'))
    .addColumn('document', 'jsonb', (c) => c.notNull())
    /** Optimistic concurrency for the admin editor: bumped on every save. */
    .addColumn('revision', 'integer', (c) => c.notNull().defaultTo(1))
    .addColumn('updated_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('updated_by', 'uuid')
    .execute();

  await db.schema
    .createTable('menu_versions')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('location_id', 'uuid', (c) => c.notNull().references('locations.id'))
    .addColumn('version', 'integer', (c) => c.notNull())
    .addColumn('document', 'jsonb', (c) => c.notNull())
    .addColumn('checksum', 'text', (c) => c.notNull())
    .addColumn('published_at', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('published_by', 'uuid')
    .addColumn('notes', 'text')
    .addUniqueConstraint('menu_versions_location_version_key', ['location_id', 'version'])
    .execute();
  await db.schema
    .createIndex('menu_versions_latest_idx')
    .on('menu_versions')
    .columns(['location_id', 'version desc'])
    .execute();
  await sql`
    CREATE TRIGGER menu_versions_append_only
    BEFORE UPDATE OR DELETE ON menu_versions
    FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('menu_versions').execute();
  await db.schema.dropTable('menu_drafts').execute();
}
