import { sql, type Kysely } from 'kysely';

/** Preserve all existing tickets. Paper preparation and active kitchen work have separate histories. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE production_tickets ADD COLUMN purpose text NOT NULL DEFAULT 'PRODUCTION'
      CHECK (purpose IN ('PRODUCTION', 'SCHEDULED_PAPER'));
    ALTER TABLE production_tickets DROP CONSTRAINT production_tickets_order_id_station_id_order_revision_key;
    ALTER TABLE production_tickets ADD UNIQUE(order_id, station_id, order_revision, purpose);
    CREATE TABLE kitchen_day_openings (
      location_id uuid NOT NULL REFERENCES locations(id),
      calendar_date text NOT NULL CHECK (calendar_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      opened_at timestamptz NOT NULL,
      device_id text NOT NULL,
      employee_id text,
      PRIMARY KEY(location_id, calendar_date)
    );
    CREATE TRIGGER kitchen_day_openings_append_only BEFORE UPDATE OR DELETE ON kitchen_day_openings
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}
