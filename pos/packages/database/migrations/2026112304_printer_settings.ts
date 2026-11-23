import { sql, type Kysely } from 'kysely';

/**
 * Per-printer settings (2026-11-23, the owner's POSBANK A11 and the Star printers): how the
 * cash drawer is pulsed, how the paper is cut and fed, and whether the printer is asked for
 * its status. They were fixed in the code; a printer's manual decides them.
 *
 * Only adds a column, with a default: every printer already there keeps today's behaviour
 * (an empty object means "as the code always did"). An older release ignores the column.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE printers
      ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE printers DROP COLUMN IF EXISTS settings;`.execute(db);
}
