import { sql, type Kysely } from 'kysely';

/**
 * M9-T08b: the time clock. One row per shift (clock in to clock out), its breaks, and a
 * record of every manager edit with the reason. An employee has at most one open shift,
 * and a shift at most one open break. Managers and the owner get TIME_MANAGE.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE time_entries (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      employee_id uuid NOT NULL REFERENCES employees(id),
      clock_in_at timestamptz NOT NULL,
      clock_out_at timestamptz,
      clock_in_device_id uuid REFERENCES devices(id),
      clock_out_device_id uuid REFERENCES devices(id),
      revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      CHECK (clock_out_at IS NULL OR clock_out_at >= clock_in_at)
    );
    CREATE UNIQUE INDEX time_entries_one_open ON time_entries (employee_id)
      WHERE clock_out_at IS NULL;
    CREATE INDEX time_entries_by_time ON time_entries (location_id, clock_in_at);

    CREATE TABLE time_breaks (
      id uuid PRIMARY KEY,
      entry_id uuid NOT NULL REFERENCES time_entries(id),
      kind text NOT NULL CHECK (kind IN ('MEAL', 'REST')),
      start_at timestamptz NOT NULL,
      end_at timestamptz,
      CHECK (end_at IS NULL OR end_at >= start_at)
    );
    CREATE UNIQUE INDEX time_breaks_one_open ON time_breaks (entry_id) WHERE end_at IS NULL;
    CREATE INDEX time_breaks_by_entry ON time_breaks (entry_id, start_at);

    CREATE TABLE time_entry_edits (
      id uuid PRIMARY KEY,
      entry_id uuid NOT NULL REFERENCES time_entries(id),
      edited_by uuid NOT NULL REFERENCES employees(id),
      reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
      before jsonb NOT NULL,
      after jsonb NOT NULL,
      created_at timestamptz NOT NULL
    );
    CREATE INDEX time_entry_edits_by_entry ON time_entry_edits (entry_id, created_at);

    UPDATE roles SET permissions = permissions || '["TIME_MANAGE"]'::jsonb
      WHERE id IN ('OWNER', 'MANAGER') AND NOT permissions @> '["TIME_MANAGE"]'::jsonb;
  `.execute(db);
}
export function down(): Promise<void> {
  throw new Error('Time clock rollback needs an explicit reviewed migration');
}
