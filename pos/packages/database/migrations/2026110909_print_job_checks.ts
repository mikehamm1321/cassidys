import { sql, type Kysely } from 'kysely';

/**
 * Runbook gap found in M10-T09: an uncertain (or failed) print job kept the printer alert red
 * forever, with no way to say the paper was checked. A manager now records the check: it
 * printed, it is not needed, or it was reprinted. The job keeps its status (what the hub
 * knows about the printer); the alert stops counting checked jobs.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE print_jobs
      ADD COLUMN checked_at timestamptz,
      ADD COLUMN checked_outcome text
        CHECK (checked_outcome IN ('PRINTED', 'NOT_NEEDED', 'REPRINTED')),
      ADD COLUMN checked_by_employee_id text,
      ADD CONSTRAINT print_jobs_checked_complete
        CHECK ((checked_at IS NULL) = (checked_outcome IS NULL)),
      ADD CONSTRAINT print_jobs_checked_only_unresolved
        CHECK (checked_at IS NULL OR status IN ('FAILED', 'UNKNOWN'));
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE print_jobs
      DROP CONSTRAINT IF EXISTS print_jobs_checked_only_unresolved,
      DROP CONSTRAINT IF EXISTS print_jobs_checked_complete,
      DROP COLUMN IF EXISTS checked_by_employee_id,
      DROP COLUMN IF EXISTS checked_outcome,
      DROP COLUMN IF EXISTS checked_at;
  `.execute(db);
}
