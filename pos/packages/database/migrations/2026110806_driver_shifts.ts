import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE employees ADD CONSTRAINT employees_location_id_key UNIQUE(location_id,id);
    CREATE TABLE driver_shifts (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      employee_id uuid NOT NULL,
      bank_cents bigint NOT NULL CHECK(bank_cents BETWEEN 0 AND 9007199254740991),
      status text NOT NULL CHECK(status IN ('OPEN','CLOSED')),
      availability text NOT NULL CHECK(availability IN ('AVAILABLE','UNAVAILABLE')),
      version integer NOT NULL CHECK(version > 0),
      opened_at timestamptz NOT NULL,
      closed_at timestamptz,
      UNIQUE(location_id,id),
      FOREIGN KEY(location_id,employee_id) REFERENCES employees(location_id,id),
      CHECK((status = 'OPEN' AND closed_at IS NULL) OR
        (status = 'CLOSED' AND closed_at IS NOT NULL AND closed_at >= opened_at AND availability = 'UNAVAILABLE'))
    );
    CREATE UNIQUE INDEX driver_one_open_shift ON driver_shifts(location_id,employee_id) WHERE status = 'OPEN';
    CREATE TABLE driver_shift_events (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL,
      shift_id uuid NOT NULL,
      version integer NOT NULL CHECK(version > 0),
      command_key text NOT NULL CHECK(length(command_key) BETWEEN 1 AND 256),
      command_hash text NOT NULL,
      event_type text NOT NULL CHECK(event_type IN ('OPEN','AVAILABILITY','CLOSE')),
      recorded_at timestamptz NOT NULL,
      device_id text NOT NULL,
      employee_id uuid NOT NULL,
      snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot) = 'object'),
      UNIQUE(location_id,command_key),
      UNIQUE(shift_id,version),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_shifts(location_id,id)
    );
    CREATE TRIGGER driver_shift_events_append_only BEFORE UPDATE OR DELETE ON driver_shift_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    UPDATE roles SET permissions = permissions || '["DRIVER_SHIFT_MANAGE"]'::jsonb
      WHERE id IN ('OWNER','MANAGER') AND NOT permissions @> '["DRIVER_SHIFT_MANAGE"]'::jsonb;
  `.execute(db);
}
