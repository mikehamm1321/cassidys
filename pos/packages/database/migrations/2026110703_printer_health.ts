import { sql, type Kysely } from 'kysely';
/** Observations only; no device status inferred or printer addresses configured. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE printer_health (
    printer_id uuid PRIMARY KEY,
    location_id uuid NOT NULL,
    health text NOT NULL CHECK (health IN ('READY','QUEUE_READY','PAPER_LOW','PAPER_OUT','COVER_OPEN','OFFLINE','PAUSED','ERROR','UNKNOWN')),
    checked_at timestamptz NOT NULL,
    FOREIGN KEY(location_id,printer_id) REFERENCES printers(location_id,id)
  );`.execute(db);
}
