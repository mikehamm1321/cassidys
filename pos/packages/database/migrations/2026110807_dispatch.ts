import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_shifts ADD CONSTRAINT driver_shifts_employee_key UNIQUE(location_id,id,employee_id);
    CREATE TABLE delivery_runs (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      shift_id uuid NOT NULL,
      employee_id uuid NOT NULL,
      version integer NOT NULL CHECK(version > 0),
      status text NOT NULL CHECK(status IN ('DEPARTED','RETURNED')),
      departed_at timestamptz NOT NULL,
      returned_at timestamptz,
      UNIQUE(location_id,id),
      FOREIGN KEY(location_id,shift_id,employee_id) REFERENCES driver_shifts(location_id,id,employee_id),
      CHECK((status='DEPARTED' AND returned_at IS NULL) OR (status='RETURNED' AND returned_at >= departed_at AND returned_at IS NOT NULL))
    );
    CREATE UNIQUE INDEX delivery_one_active_shift ON delivery_runs(location_id,shift_id) WHERE status='DEPARTED';
    CREATE UNIQUE INDEX delivery_one_active_driver ON delivery_runs(location_id,employee_id) WHERE status='DEPARTED';
    CREATE TABLE delivery_run_stops (
      location_id uuid NOT NULL,
      run_id uuid NOT NULL,
      order_id uuid NOT NULL,
      position integer NOT NULL CHECK(position BETWEEN 1 AND 3),
      delivered_at timestamptz,
      active boolean NOT NULL,
      PRIMARY KEY(run_id,order_id),
      UNIQUE(run_id,position),
      FOREIGN KEY(location_id,run_id) REFERENCES delivery_runs(location_id,id),
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id)
    );
    CREATE UNIQUE INDEX delivery_one_active_order ON delivery_run_stops(location_id,order_id) WHERE active;
    CREATE TABLE delivery_events (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL,
      run_id uuid NOT NULL,
      version integer NOT NULL CHECK(version > 0),
      command_key text NOT NULL CHECK(length(command_key) BETWEEN 1 AND 256),
      command_hash text NOT NULL,
      event_type text NOT NULL CHECK(event_type IN ('DEPART','DELIVER','RETURN')),
      recorded_at timestamptz NOT NULL,
      device_id text NOT NULL,
      employee_id uuid NOT NULL,
      snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object'),
      UNIQUE(location_id,command_key),
      UNIQUE(run_id,version),
      FOREIGN KEY(location_id,run_id) REFERENCES delivery_runs(location_id,id)
    );
    CREATE TRIGGER delivery_events_append_only BEFORE UPDATE OR DELETE ON delivery_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    UPDATE roles SET permissions=permissions || '["DELIVERY_RUN_MANAGE"]'::jsonb
      WHERE id IN ('OWNER','MANAGER') AND NOT permissions @> '["DELIVERY_RUN_MANAGE"]'::jsonb;
  `.execute(db);
}
