import { sql, type Kysely } from 'kysely';

/**
 * `shift_plan_edits` is the manager change log for the shift plan (2026111010). Like every
 * other change log it may only grow: the code only inserts and reads it, and no erasure path
 * touches it, so updates and deletes are refused.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TRIGGER shift_plan_edits_append_only BEFORE UPDATE OR DELETE ON shift_plan_edits
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TRIGGER IF EXISTS shift_plan_edits_append_only ON shift_plan_edits`.execute(db);
}
