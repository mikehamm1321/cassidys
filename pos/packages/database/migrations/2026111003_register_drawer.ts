import { sql, type Kysely } from 'kysely';

/**
 * M6-T11: the register's cash drawer (BLUEPRINT §12.3, Q-55, Q-40).
 *
 * The drawer hangs on the drawer port of a printer. Each terminal that stands at a register
 * names that printer (`devices.drawer_printer_id`); a terminal without one opens nothing.
 *
 * `drawer_opens` is both the register log and the queue the hardware service works from:
 * one row per request to open a drawer, with who, where and why. Reasons: staff pressed
 * "No sale", or a payment was recorded (or cash given back) at that terminal. A request is
 * good for a few seconds only (`expires_at`): it is sent once or not at all, never later,
 * so a drawer cannot pop open after the printer comes back with nobody standing at it.
 * Who, where and why never change, a finished request never runs again, and rows are
 * never deleted.
 *
 * "No sale" is used all day at the shop (Q-55): cashiers get NO_SALE. Staff without it
 * need a cashier's or manager's PIN for each opening.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE devices ADD COLUMN drawer_printer_id uuid;
    ALTER TABLE devices ADD CONSTRAINT devices_drawer_printer_fk
      FOREIGN KEY(location_id, drawer_printer_id) REFERENCES printers(location_id, id);
    CREATE TABLE drawer_opens (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      printer_id uuid NOT NULL,
      reason text NOT NULL CHECK(reason IN ('NO_SALE','CASH_PAYMENT','CREDIT_PAYMENT','CASH_RETURNED')),
      payment_id uuid,
      employee_id uuid NOT NULL REFERENCES employees(id),
      device_id uuid NOT NULL REFERENCES devices(id),
      approved_by_employee_id uuid REFERENCES employees(id),
      note text CHECK(note IS NULL OR char_length(note) BETWEEN 1 AND 200),
      request_key text NOT NULL CHECK(btrim(request_key) <> ''),
      requested_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      status text NOT NULL DEFAULT 'QUEUED'
        CHECK(status IN ('QUEUED','SENDING','SENT','EXPIRED','FAILED','UNKNOWN')),
      attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 1),
      locked_by text,
      locked_at timestamptz,
      last_error text,
      sent_at timestamptz,
      UNIQUE(location_id, id),
      UNIQUE(location_id, request_key),
      FOREIGN KEY(location_id, printer_id) REFERENCES printers(location_id, id),
      FOREIGN KEY(location_id, payment_id) REFERENCES payments(location_id, id),
      -- Seconds, not minutes: a late drawer is worse than a drawer that stays shut.
      CHECK(expires_at > requested_at AND expires_at <= requested_at + interval '60 seconds'),
      CHECK((reason = 'NO_SALE') = (payment_id IS NULL)),
      CHECK((status = 'SENDING') = (locked_by IS NOT NULL AND locked_at IS NOT NULL)),
      CHECK((status = 'SENT') = (sent_at IS NOT NULL)),
      -- Never tried while waiting or once expired; tried exactly once otherwise.
      CHECK((status IN ('QUEUED','EXPIRED')) = (attempts = 0))
    );
    CREATE INDEX drawer_opens_pending ON drawer_opens(location_id, requested_at)
      WHERE status IN ('QUEUED','SENDING');
    CREATE INDEX drawer_opens_by_time ON drawer_opens(location_id, requested_at);
    CREATE FUNCTION guard_drawer_open() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'The register log is never deleted' USING ERRCODE='23514';
      END IF;
      IF (NEW.id, NEW.location_id, NEW.printer_id, NEW.reason, NEW.employee_id, NEW.device_id,
          NEW.request_key, NEW.requested_at, NEW.expires_at)
        IS DISTINCT FROM
         (OLD.id, OLD.location_id, OLD.printer_id, OLD.reason, OLD.employee_id, OLD.device_id,
          OLD.request_key, OLD.requested_at, OLD.expires_at)
        OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
        OR NEW.approved_by_employee_id IS DISTINCT FROM OLD.approved_by_employee_id
        OR NEW.note IS DISTINCT FROM OLD.note THEN
        RAISE EXCEPTION 'Who opened the drawer, where and why cannot be changed' USING ERRCODE='23514';
      END IF;
      -- Waiting, then one try, then finished for good: nothing is ever sent a second time.
      IF NOT ((OLD.status = 'QUEUED' AND NEW.status IN ('SENDING','EXPIRED'))
           OR (OLD.status = 'SENDING' AND NEW.status IN ('SENT','FAILED','UNKNOWN'))) THEN
        RAISE EXCEPTION 'A drawer request cannot go from % to %', OLD.status, NEW.status USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER drawer_open_guard BEFORE UPDATE OR DELETE ON drawer_opens
      FOR EACH ROW EXECUTE FUNCTION guard_drawer_open();
    UPDATE roles SET permissions = permissions || '["NO_SALE"]'::jsonb
      WHERE id = 'CASHIER' AND NOT permissions @> '["NO_SALE"]'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Each "No sale" is also in audit_logs (NO_SALE), which stays.
  await sql`
    UPDATE roles SET permissions = permissions - 'NO_SALE' WHERE id = 'CASHIER';
    DROP TABLE drawer_opens;
    DROP FUNCTION guard_drawer_open();
    ALTER TABLE devices DROP CONSTRAINT devices_drawer_printer_fk;
    ALTER TABLE devices DROP COLUMN drawer_printer_id;
  `.execute(db);
}
