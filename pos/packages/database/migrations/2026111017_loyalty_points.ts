import { sql, type Kysely } from 'kysely';

/**
 * M8-T10a loyalty points: a consent log and an append-only points ledger. No redemption yet
 * (it will be one more entry kind once the owner sets the rules).
 *
 * - `loyalty_memberships`: each recorded yes (JOIN) or no (LEAVE), who recorded it and when.
 *   The latest row is the customer's current answer.
 * - `loyalty_entries`: EARN (one per order), REVERSE (one per recorded refund), ADJUST (a
 *   manager's correction with a reason; one per request key). The balance is the sum of
 *   `points`, and the database refuses any insert that would take it below zero.
 *
 * Both tables refuse every UPDATE (`forbid_mutation`). DELETE is refused too, except while a
 * customer erasure runs for that very customer (`cassidys.privacy_erasure` = their id, set
 * only by the privacy store): erasure removes their loyalty rows with the rest of their data.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE loyalty_memberships (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      customer_id uuid NOT NULL,
      action text NOT NULL CHECK (action IN ('JOIN', 'LEAVE')),
      employee_id uuid NOT NULL,
      device_id text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 64),
      recorded_at timestamptz NOT NULL,
      -- Insert order, for "the latest answer" when two land in the same instant.
      seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      FOREIGN KEY (location_id, customer_id) REFERENCES customers(location_id, id)
    );
    CREATE INDEX loyalty_memberships_customer
      ON loyalty_memberships(location_id, customer_id, recorded_at);

    CREATE TABLE loyalty_entries (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      customer_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('EARN', 'REVERSE', 'ADJUST')),
      points integer NOT NULL,
      order_id uuid,
      refund_id uuid,
      reason text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 200),
      employee_id uuid,
      device_id text CHECK (device_id IS NULL OR length(device_id) BETWEEN 1 AND 64),
      base_cents bigint,
      points_per_dollar integer CHECK (points_per_dollar IS NULL OR points_per_dollar BETWEEN 1 AND 100),
      refund_cents bigint CHECK (refund_cents IS NULL OR refund_cents > 0),
      order_total_cents bigint,
      clamped_points integer NOT NULL DEFAULT 0 CHECK (clamped_points >= 0),
      request_key text CHECK (request_key IS NULL OR length(request_key) BETWEEN 1 AND 200),
      created_at timestamptz NOT NULL,
      seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      FOREIGN KEY (location_id, customer_id) REFERENCES customers(location_id, id),
      FOREIGN KEY (location_id, order_id) REFERENCES orders(location_id, id),
      FOREIGN KEY (location_id, refund_id) REFERENCES tender_refunds(location_id, id),
      CHECK (kind <> 'EARN' OR (points > 0 AND order_id IS NOT NULL AND refund_id IS NULL
        AND base_cents IS NOT NULL AND points_per_dollar IS NOT NULL AND reason IS NULL
        AND clamped_points = 0 AND request_key IS NULL)),
      CHECK (kind <> 'REVERSE' OR (points <= 0 AND (points < 0 OR clamped_points > 0)
        AND order_id IS NOT NULL AND refund_id IS NOT NULL AND refund_cents IS NOT NULL
        AND order_total_cents IS NOT NULL AND reason IS NULL AND request_key IS NULL)),
      CHECK (kind <> 'ADJUST' OR (points <> 0 AND order_id IS NULL AND refund_id IS NULL
        AND reason IS NOT NULL AND employee_id IS NOT NULL AND request_key IS NOT NULL
        AND clamped_points = 0))
    );
    CREATE UNIQUE INDEX loyalty_one_earn_per_order ON loyalty_entries(order_id) WHERE kind = 'EARN';
    CREATE UNIQUE INDEX loyalty_one_reverse_per_refund ON loyalty_entries(refund_id) WHERE kind = 'REVERSE';
    CREATE UNIQUE INDEX loyalty_adjust_request ON loyalty_entries(location_id, request_key)
      WHERE request_key IS NOT NULL;
    CREATE INDEX loyalty_entries_customer ON loyalty_entries(location_id, customer_id, created_at);

    CREATE FUNCTION loyalty_balance_not_negative() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      balance bigint;
    BEGIN
      SELECT COALESCE(sum(points), 0) INTO balance FROM loyalty_entries
        WHERE location_id = NEW.location_id AND customer_id = NEW.customer_id;
      IF balance + NEW.points < 0 THEN
        RAISE EXCEPTION 'A loyalty balance cannot go below zero'
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER loyalty_entries_balance BEFORE INSERT ON loyalty_entries
      FOR EACH ROW EXECUTE FUNCTION loyalty_balance_not_negative();

    CREATE FUNCTION loyalty_delete_only_on_erasure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('cassidys.privacy_erasure', true) = OLD.customer_id::text THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END $$;

    CREATE TRIGGER loyalty_memberships_append_only BEFORE UPDATE ON loyalty_memberships
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER loyalty_memberships_no_delete BEFORE DELETE ON loyalty_memberships
      FOR EACH ROW EXECUTE FUNCTION loyalty_delete_only_on_erasure();
    CREATE TRIGGER loyalty_entries_append_only BEFORE UPDATE ON loyalty_entries
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER loyalty_entries_no_delete BEFORE DELETE ON loyalty_entries
      FOR EACH ROW EXECUTE FUNCTION loyalty_delete_only_on_erasure();
  `.execute(db);
}

// Rolling back the code leaves these tables as they are (the previous release never reads
// them). Removing a customer's points is a decision for a person, never a side effect.
export function down(): Promise<void> {
  throw new Error('Loyalty points rollback needs an explicit reviewed migration');
}
