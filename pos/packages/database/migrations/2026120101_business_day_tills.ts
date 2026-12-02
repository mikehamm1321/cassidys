import { sql, type Kysely } from 'kysely';

/**
 * RPT-S4 (owner, 2026-12-01, the float half of Q-40): the register's opening and closing till
 * for each business day, typed by a manager (`contracts/src/till.ts` says what they mean).
 *
 * - One row per location and business date; either amount may be typed first, so each is
 *   nullable, but a row always holds at least one. 0 to $5,000.00 (Q-139, a typo guard).
 * - `version` starts at 1 and goes up with each save: the store saves only over the version the
 *   manager saw.
 * - Once the day is closed its till never changes (the close is final): the guard takes the
 *   shared side of the business-day gate, as every money write does, and refuses an insert,
 *   change or removal for a closed day. The close takes the exclusive side, so a save and a
 *   close never pass each other.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE business_day_tills (
      location_id uuid NOT NULL REFERENCES locations(id),
      business_date date NOT NULL,
      opening_cents bigint CHECK (opening_cents IS NULL OR opening_cents BETWEEN 0 AND 500000),
      closing_cents bigint CHECK (closing_cents IS NULL OR closing_cents BETWEEN 0 AND 500000),
      version integer NOT NULL CHECK (version >= 1),
      updated_by_employee_id uuid NOT NULL,
      updated_at timestamptz NOT NULL,
      PRIMARY KEY (location_id, business_date),
      CHECK (opening_cents IS NOT NULL OR closing_cents IS NOT NULL),
      FOREIGN KEY (location_id, updated_by_employee_id) REFERENCES employees(location_id, id)
    );

    CREATE OR REPLACE FUNCTION guard_business_day_till() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      loc uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.location_id ELSE NEW.location_id END;
      day date := CASE WHEN TG_OP = 'DELETE' THEN OLD.business_date ELSE NEW.business_date END;
    BEGIN
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Business-day writes require read committed isolation' USING ERRCODE = 'PBD02';
      END IF;
      IF TG_OP = 'UPDATE' AND (NEW.location_id <> OLD.location_id OR NEW.business_date <> OLD.business_date) THEN
        RAISE EXCEPTION 'A till keeps its business day';
      END IF;
      PERFORM pg_advisory_xact_lock_shared(business_day_gate(loc));
      -- A separate statement after the wait observes a close that committed while we waited.
      IF EXISTS (SELECT 1 FROM business_days WHERE location_id = loc AND business_date = day) THEN
        RAISE EXCEPTION 'This business day is closed; its till can no longer change' USING ERRCODE = 'PBD01';
      END IF;
      RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END $$;

    CREATE TRIGGER business_day_till_guard BEFORE INSERT OR UPDATE OR DELETE ON business_day_tills
      FOR EACH ROW EXECUTE FUNCTION guard_business_day_till();
  `.execute(db);
}

// Rolling back removes the table only while it is empty: once a manager has typed a till the
// rows are kept and the rollback refuses (the previous release never reads the table).
export async function down(db: Kysely<unknown>): Promise<void> {
  // No till can be saved between the count and the drop (the migrator runs in a transaction).
  await sql`LOCK TABLE business_day_tills IN ACCESS EXCLUSIVE MODE`.execute(db);
  const held = await sql<{ n: string }>`SELECT count(*)::text AS n FROM business_day_tills`.execute(
    db,
  );
  if (held.rows[0]?.n !== '0')
    throw new Error('Till rollback needs an explicit reviewed migration');
  await sql`
    DROP TABLE business_day_tills;
    DROP FUNCTION guard_business_day_till();
  `.execute(db);
}
