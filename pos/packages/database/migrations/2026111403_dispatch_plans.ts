import { sql, type Kysely } from 'kysely';

/**
 * Automatic delivery assignment (docs/specifications/AUTO_DISPATCH.md; owner, 2026-11-14:
 * "drivers simply get assigned deliveries and it shows up on their phone. Include a way to
 * manually change it").
 *
 * - delivery_plans: one row per driver shift, kept for the life of the shift so its version
 *   only ever goes up. A plan with no stops is no plan.
 * - delivery_plan_stops: the orders waiting for that driver, in drop order. An order is on
 *   one plan at most.
 * - delivery_plan_holds: orders a manager took off the automatic assignment.
 * - delivery_plan_events: who changed what, append-only. Ids only: no name, phone or address
 *   is ever written here, so there is nothing to erase.
 *
 * Nothing here changes an order. Leaving with a plan is the existing DEPART.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE delivery_plans (
      location_id uuid NOT NULL REFERENCES locations(id),
      shift_id uuid NOT NULL,
      employee_id uuid NOT NULL,
      version integer NOT NULL CHECK(version > 0),
      locked boolean NOT NULL DEFAULT false,
      wait_minutes integer NOT NULL DEFAULT 0 CHECK(wait_minutes >= 0),
      reason text NOT NULL DEFAULT '' CHECK(length(reason) <= 200),
      updated_at timestamptz NOT NULL,
      PRIMARY KEY(location_id,shift_id),
      FOREIGN KEY(location_id,shift_id,employee_id) REFERENCES driver_shifts(location_id,id,employee_id)
    );
    CREATE TABLE delivery_plan_stops (
      location_id uuid NOT NULL,
      shift_id uuid NOT NULL,
      order_id uuid NOT NULL,
      position integer NOT NULL CHECK(position BETWEEN 1 AND 3),
      PRIMARY KEY(location_id,shift_id,order_id),
      UNIQUE(location_id,order_id),
      CONSTRAINT delivery_plan_stop_position UNIQUE(location_id,shift_id,position) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,shift_id) REFERENCES delivery_plans(location_id,shift_id) ON DELETE CASCADE,
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id)
    );
    CREATE TABLE delivery_plan_holds (
      location_id uuid NOT NULL,
      order_id uuid NOT NULL,
      held_by uuid NOT NULL,
      held_at timestamptz NOT NULL,
      PRIMARY KEY(location_id,order_id),
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id)
    );
    CREATE TABLE delivery_plan_events (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      event_type text NOT NULL CHECK(event_type IN
        ('PLANNED','ASSIGN','HOLD','RELEASE','REORDER','LOCK','UNLOCK','START','REPLAN')),
      shift_id uuid,
      order_id uuid,
      -- Present for a person's command; the planner's own changes have neither.
      command_key text CHECK(command_key IS NULL OR length(command_key) BETWEEN 1 AND 256),
      command_hash text,
      device_id text,
      employee_id uuid,
      -- Order and shift ids, positions, versions, the answer to replay. Never customer data.
      detail jsonb NOT NULL CHECK(jsonb_typeof(detail)='object'),
      recorded_at timestamptz NOT NULL,
      CHECK((command_key IS NULL) = (command_hash IS NULL)),
      CHECK(command_key IS NULL OR (device_id IS NOT NULL AND employee_id IS NOT NULL))
    );
    CREATE UNIQUE INDEX delivery_plan_events_key ON delivery_plan_events(location_id,command_key)
      WHERE command_key IS NOT NULL;
    CREATE INDEX delivery_plan_events_recent ON delivery_plan_events(location_id,recorded_at);
    CREATE TRIGGER delivery_plan_events_append_only BEFORE UPDATE OR DELETE ON delivery_plan_events
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE IF EXISTS delivery_plan_events;
    DROP TABLE IF EXISTS delivery_plan_holds;
    DROP TABLE IF EXISTS delivery_plan_stops;
    DROP TABLE IF EXISTS delivery_plans;
  `.execute(db);
}
