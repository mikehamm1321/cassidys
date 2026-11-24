import { sql, type Kysely } from 'kysely';

/**
 * Customer credits (ADR-0019; owner, 2026-11-24): dollars kept on a customer's file, as an
 * append-only ledger shaped like the loyalty points ledger (2026111017).
 *
 * `customer_credit_entries`, whole cents, signed:
 * - GRANT (+): a manager gives credit, with a reason; one per request key.
 * - REMOVE (-): a manager takes credit back off the file, with a reason; one per request key.
 * - USE (-): an order that has been sent takes credit; one entry for each order revision
 *   that changes how much the order uses.
 * - RETURN (+): that order gives credit back (cancelled, or changed to use less).
 *
 * What the database itself refuses, whatever the code above it does:
 * - a balance (the sum of a customer's entries) below zero. The check takes the customer's
 *   row lock first, so two terminals cannot both spend the same credit;
 * - an order returning more than it has used, or using two customers' credit;
 * - every UPDATE, and every DELETE except while that very customer is being erased
 *   (`cassidys.privacy_erasure`, set only by the privacy store).
 *
 * The CUSTOMER_CREDIT permission goes to the owner and managers (the hub still asks for a
 * holder's PIN on every grant, removal and use).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE customer_credit_entries (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      customer_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('GRANT', 'REMOVE', 'USE', 'RETURN')),
      cents bigint NOT NULL CHECK (cents <> 0),
      -- USE, RETURN: the order. GRANT: the order it makes good, when one was named.
      order_id uuid,
      -- USE, RETURN: the order revision that changed how much the order uses.
      order_revision integer CHECK (order_revision IS NULL OR order_revision >= 1),
      reason text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 200),
      -- GRANT, REMOVE: who was signed in, the manager whose PIN approved, the approval spent.
      employee_id uuid,
      approved_by_employee_id uuid,
      override_id uuid REFERENCES manager_overrides(id),
      device_id text CHECK (device_id IS NULL OR length(device_id) BETWEEN 1 AND 64),
      request_key text CHECK (request_key IS NULL OR length(request_key) BETWEEN 1 AND 200),
      created_at timestamptz NOT NULL,
      -- Insert order, for a stable "newest first" when two land in the same instant.
      seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      FOREIGN KEY (location_id, customer_id) REFERENCES customers(location_id, id),
      FOREIGN KEY (location_id, order_id) REFERENCES orders(location_id, id),
      CHECK (kind <> 'GRANT' OR (cents > 0 AND order_revision IS NULL AND reason IS NOT NULL
        AND employee_id IS NOT NULL AND approved_by_employee_id IS NOT NULL
        AND override_id IS NOT NULL AND request_key IS NOT NULL)),
      CHECK (kind <> 'REMOVE' OR (cents < 0 AND order_id IS NULL AND order_revision IS NULL
        AND reason IS NOT NULL AND employee_id IS NOT NULL
        AND approved_by_employee_id IS NOT NULL AND override_id IS NOT NULL
        AND request_key IS NOT NULL)),
      CHECK (kind <> 'USE' OR (cents < 0 AND order_id IS NOT NULL AND order_revision IS NOT NULL
        AND reason IS NULL AND request_key IS NULL AND override_id IS NULL)),
      CHECK (kind <> 'RETURN' OR (cents > 0 AND order_id IS NOT NULL
        AND order_revision IS NOT NULL AND reason IS NULL AND request_key IS NULL
        AND override_id IS NULL))
    );
    -- A grant or a removal sent twice (a retry) is written once.
    CREATE UNIQUE INDEX customer_credit_request
      ON customer_credit_entries(location_id, request_key) WHERE request_key IS NOT NULL;
    -- One change of what an order uses for each of its revisions.
    CREATE UNIQUE INDEX customer_credit_one_change_per_revision
      ON customer_credit_entries(order_id, order_revision) WHERE kind IN ('USE', 'RETURN');
    -- An approval is spent on one entry.
    CREATE UNIQUE INDEX customer_credit_one_entry_per_approval
      ON customer_credit_entries(override_id) WHERE override_id IS NOT NULL;
    CREATE INDEX customer_credit_entries_customer
      ON customer_credit_entries(location_id, customer_id, created_at);
    CREATE INDEX customer_credit_entries_order
      ON customer_credit_entries(location_id, order_id) WHERE order_id IS NOT NULL;

    CREATE FUNCTION customer_credit_entry_rules() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      balance bigint;
      used bigint;
    BEGIN
      -- One writer at a time for a customer, held until the transaction ends: the sums below
      -- are then true when this row is written.
      PERFORM 1 FROM customers
        WHERE location_id = NEW.location_id AND id = NEW.customer_id FOR NO KEY UPDATE;
      SELECT COALESCE(sum(cents), 0) INTO balance FROM customer_credit_entries
        WHERE location_id = NEW.location_id AND customer_id = NEW.customer_id;
      IF balance + NEW.cents < 0 THEN
        RAISE EXCEPTION 'A customer credit balance cannot go below zero'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.kind IN ('USE', 'RETURN') THEN
        IF EXISTS (SELECT 1 FROM customer_credit_entries
            WHERE location_id = NEW.location_id AND order_id = NEW.order_id
              AND kind IN ('USE', 'RETURN') AND customer_id <> NEW.customer_id) THEN
          RAISE EXCEPTION 'An order uses the credit of one customer only'
            USING ERRCODE = 'check_violation';
        END IF;
        SELECT COALESCE(sum(cents), 0) INTO used FROM customer_credit_entries
          WHERE location_id = NEW.location_id AND order_id = NEW.order_id
            AND kind IN ('USE', 'RETURN');
        -- "used" is zero or negative (what the order has taken). It may never turn positive.
        IF used + NEW.cents > 0 THEN
          RAISE EXCEPTION 'An order cannot return more credit than it has used'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER customer_credit_entries_rules BEFORE INSERT ON customer_credit_entries
      FOR EACH ROW EXECUTE FUNCTION customer_credit_entry_rules();

    CREATE FUNCTION customer_credit_delete_only_on_erasure() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('cassidys.privacy_erasure', true) = OLD.customer_id::text THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END $$;
    CREATE TRIGGER customer_credit_entries_append_only BEFORE UPDATE ON customer_credit_entries
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER customer_credit_entries_no_delete BEFORE DELETE ON customer_credit_entries
      FOR EACH ROW EXECUTE FUNCTION customer_credit_delete_only_on_erasure();

    UPDATE roles SET permissions = permissions || '["CUSTOMER_CREDIT"]'::jsonb
      WHERE id IN ('OWNER', 'MANAGER') AND NOT permissions @> '["CUSTOMER_CREDIT"]'::jsonb;
  `.execute(db);
}

// Rolling back the code leaves the table as it is (the previous release never reads it).
// Removing a customer's credit is a decision for a person, never a side effect.
export function down(): Promise<void> {
  throw new Error('Customer credits rollback needs an explicit reviewed migration');
}
