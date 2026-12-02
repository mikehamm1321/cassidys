import { sql, type Kysely } from 'kysely';

/**
 * Owner request 2026-11-09: a third ticket purpose, ADVANCE_NOTICE, for the wall ticket that
 * prints when an order for a later day is taken. Like SCHEDULED_PAPER it is paper only: the
 * kitchen screens and kitchen counts read PRODUCTION tickets alone. Widens the check.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE production_tickets DROP CONSTRAINT IF EXISTS production_tickets_purpose_check;
    ALTER TABLE production_tickets ADD CONSTRAINT production_tickets_purpose_check
      CHECK (purpose IN ('PRODUCTION', 'SCHEDULED_PAPER', 'ADVANCE_NOTICE'));
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  // Existing wall tickets stay (print jobs refer to them); only new ones are refused.
  await sql`
    ALTER TABLE production_tickets DROP CONSTRAINT IF EXISTS production_tickets_purpose_check;
    ALTER TABLE production_tickets ADD CONSTRAINT production_tickets_purpose_check
      CHECK (purpose IN ('PRODUCTION', 'SCHEDULED_PAPER')) NOT VALID;
  `.execute(db);
}
