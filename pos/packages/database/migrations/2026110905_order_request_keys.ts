import { sql, type Kysely } from 'kysely';

/**
 * M10-T05 / risk R-10: each order revision remembers which request wrote it (a hash of
 * the idempotency scope and key). When the hub dies after saving a change but before
 * recording its answer, the terminal's replay finds its own revision and is told the
 * change is done, instead of being refused as stale. Additive; old rows stay null.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE order_revisions ADD COLUMN IF NOT EXISTS request_key text;
    CREATE INDEX IF NOT EXISTS order_revisions_by_request
      ON order_revisions (order_id, request_key) WHERE request_key IS NOT NULL;
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS order_revisions_by_request;
    ALTER TABLE order_revisions DROP COLUMN IF EXISTS request_key;
  `.execute(db);
}
