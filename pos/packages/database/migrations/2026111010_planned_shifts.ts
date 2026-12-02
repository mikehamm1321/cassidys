import { sql, type Kysely } from 'kysely';

/**
 * M9-T09a: advance shift planning. Planned shifts live in their own tables and never touch
 * the time clock (`time_entries`), payroll or the labor report: a plan is not worked time.
 *
 * - `planned_shifts`: one row per planned shift, local wall-clock times ("HH:MM"; an end at
 *   or before the start passes midnight). DRAFT until its week is published. Deleting keeps
 *   the row (deleted_at) so the change log can still point at it.
 * - `planned_shift_weeks`: when each workweek was last published, and by whom.
 * - `employee_unavailability`: times someone cannot work, every week on a weekday or on one
 *   date, all day or between two times. Entered by a manager.
 * - `shift_plan_edits`: every manager change (shift, availability, publish) with who, when,
 *   before and after.
 * No new permission: managers and the owner plan with TIME_MANAGE, as for time clock fixes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE planned_shifts (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      employee_id uuid NOT NULL REFERENCES employees(id),
      work_date date NOT NULL,
      start_time text NOT NULL CHECK (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      end_time text NOT NULL CHECK (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      role text CHECK (role IS NULL OR length(role) BETWEEN 1 AND 40),
      note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 200),
      state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'PUBLISHED')),
      revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
      created_by uuid NOT NULL REFERENCES employees(id),
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      deleted_at timestamptz,
      deleted_by uuid REFERENCES employees(id),
      CHECK (start_time <> end_time),
      CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
    );
    CREATE INDEX planned_shifts_by_date ON planned_shifts (location_id, work_date)
      WHERE deleted_at IS NULL;
    CREATE INDEX planned_shifts_by_employee ON planned_shifts (employee_id, work_date)
      WHERE deleted_at IS NULL;

    CREATE TABLE planned_shift_weeks (
      location_id uuid NOT NULL REFERENCES locations(id),
      week_start date NOT NULL,
      published_at timestamptz NOT NULL,
      published_by uuid NOT NULL REFERENCES employees(id),
      publish_count integer NOT NULL DEFAULT 1 CHECK (publish_count >= 1),
      PRIMARY KEY (location_id, week_start)
    );

    CREATE TABLE employee_unavailability (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      employee_id uuid NOT NULL REFERENCES employees(id),
      weekday smallint CHECK (weekday IS NULL OR weekday BETWEEN 0 AND 6),
      on_date date,
      start_time text CHECK (start_time IS NULL OR start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      end_time text CHECK (end_time IS NULL OR end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
      note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 200),
      created_by uuid NOT NULL REFERENCES employees(id),
      created_at timestamptz NOT NULL,
      CHECK ((weekday IS NULL) <> (on_date IS NULL)),
      CHECK ((start_time IS NULL) = (end_time IS NULL)),
      CHECK (start_time IS NULL OR start_time <> end_time)
    );
    CREATE INDEX employee_unavailability_by_employee
      ON employee_unavailability (location_id, employee_id);

    CREATE TABLE shift_plan_edits (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      subject text NOT NULL CHECK (subject IN ('SHIFT', 'AVAILABILITY', 'WEEK')),
      subject_id text NOT NULL,
      action text NOT NULL CHECK (action IN ('CREATE', 'CHANGE', 'DELETE', 'SET', 'PUBLISH')),
      edited_by uuid NOT NULL REFERENCES employees(id),
      before jsonb NOT NULL,
      after jsonb NOT NULL,
      created_at timestamptz NOT NULL
    );
    CREATE INDEX shift_plan_edits_by_subject
      ON shift_plan_edits (location_id, subject, subject_id, created_at);
  `.execute(db);
}
export function down(): Promise<void> {
  throw new Error('Shift planning rollback needs an explicit reviewed migration');
}
