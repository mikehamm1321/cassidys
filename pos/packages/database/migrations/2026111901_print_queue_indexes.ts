import { sql, type Kysely } from 'kysely';

/**
 * Two indexes for the print queue (audit and review of 2026-11-19). Only adds indexes.
 *
 * The printing service asks for the next ticket every quarter of a second. Since the queue
 * learned to pause a stalled printer, that question also asks "is this printer sending
 * something now?" and, when a send ends uncertain, "when did this printer last print?".
 * Both read every print job ever made, so they slow down as the year's tickets pile up.
 *
 * - print_jobs_sending_idx: the one or two jobs being sent now, by printer. Partial.
 * - print_jobs_sent_idx: the newest finished print of each printer.
 *
 * Plain CREATE INDEX, as in 2026111501: migrations run inside a transaction.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS print_jobs_sending_idx
      ON print_jobs(printer_id)
      WHERE status = 'SENDING';
    CREATE INDEX IF NOT EXISTS print_jobs_sent_idx
      ON print_jobs(printer_id, sent_at)
      WHERE status = 'SENT';
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS print_jobs_sent_idx;
    DROP INDEX IF EXISTS print_jobs_sending_idx;
  `.execute(db);
}
