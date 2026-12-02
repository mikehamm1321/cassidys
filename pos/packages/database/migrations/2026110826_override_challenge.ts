import { sql, type Kysely } from 'kysely';

/**
 * M6-T10d: a manager approval names the change it approves. When the hub refuses a
 * change for want of a permission it answers a challenge (a hash of the order, the
 * permission, the revision and the exact change); the approval stores it, and the order
 * write spends the approval only for that same change, from the same session, inside
 * its own transaction.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE manager_overrides
      ADD COLUMN challenge text CHECK (challenge IS NULL OR challenge ~ '^[0-9a-f]{64}$');
  `.execute(db);
}
