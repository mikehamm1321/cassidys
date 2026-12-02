import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE payments (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, order_id uuid NOT NULL, shift_id uuid NOT NULL,
      command_id uuid NOT NULL UNIQUE, journal_id uuid NOT NULL UNIQUE,
      tender_type text NOT NULL CHECK(tender_type='CASH'), state text NOT NULL CHECK(state='CAPTURED'),
      amount_cents bigint NOT NULL CHECK(amount_cents BETWEEN 1 AND 9007199254740991),
      tendered_cents bigint NOT NULL CHECK(tendered_cents BETWEEN amount_cents AND 9007199254740991),
      change_cents bigint NOT NULL CHECK(change_cents=tendered_cents-amount_cents),
      order_revision integer NOT NULL CHECK(order_revision>1), captured_at timestamptz NOT NULL,
      created_txid bigint NOT NULL DEFAULT txid_current(), UNIQUE(location_id,id), UNIQUE(order_id,order_revision),
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_shifts(location_id,id),
      FOREIGN KEY(location_id,command_id,shift_id) REFERENCES money_commands(location_id,id,shift_id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id)
    );
    CREATE INDEX payments_order ON payments(location_id,order_id);
    CREATE TRIGGER payments_append_only BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    ALTER TABLE driver_cash_movements ADD COLUMN payment_id uuid;
    ALTER TABLE driver_cash_movements ADD FOREIGN KEY(location_id,payment_id) REFERENCES payments(location_id,id);
    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='driver_cash_movements'::regclass AND contype='c' LOOP
        EXECUTE format('ALTER TABLE driver_cash_movements DROP CONSTRAINT %I',c.conname);
      END LOOP;
    END $$;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_object CHECK(jsonb_typeof(payload)='object');
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_amount CHECK(COALESCE(
      jsonb_typeof(payload->'amountCents')='number' AND (payload->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991
      AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric),false));
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL
        AND payload - 'type' - 'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload - 'type' - 'amountCents' - 'drawerId'='{}'::jsonb) OR
      (payload->>'type'='CASH_CAPTURED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL
        AND payload - 'type' - 'amountCents' - 'paymentId' - 'orderId'='{}'::jsonb),false));
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type'<>'CASH_CAPTURED') EXECUTE FUNCTION validate_cash_movement();
    CREATE FUNCTION validate_cash_capture() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; p payments%ROWTYPE; m driver_cash_movements%ROWTYPE; total numeric; captured numeric; revision_captured numeric;
    BEGIN
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=p.command_id;
      SELECT * INTO STRICT m FROM driver_cash_movements WHERE command_id=c.id;
      IF p.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'CAPTURE_CASH'
        OR c.request->>'type' IS DISTINCT FROM c.type
        OR (c.request->>'orderId')::uuid IS DISTINCT FROM p.order_id
        OR (c.request->>'shiftId')::uuid IS DISTINCT FROM p.shift_id
        OR (c.request->>'amountCents')::bigint IS DISTINCT FROM p.amount_cents
        OR (c.request->>'tenderedCents')::bigint IS DISTINCT FROM p.tendered_cents
        OR p.captured_at<>c.recorded_at OR m.recorded_at<>c.recorded_at
        OR m.payment_id IS DISTINCT FROM p.id OR m.journal_id IS DISTINCT FROM p.journal_id
        OR m.payload IS DISTINCT FROM jsonb_build_object('type','CASH_CAPTURED','paymentId',p.id,'orderId',p.order_id,'amountCents',p.amount_cents) THEN
        RAISE EXCEPTION 'Cash capture must match its command and movement';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=p.journal_id AND j.source_type='CASH_CAPTURED'
        AND j.source_id=p.id AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=p.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings j JOIN money_accounts a ON a.id=j.account_id
          WHERE j.transaction_id=p.journal_id AND a.kind='DRIVER_CASH' AND a.shift_id=p.shift_id AND j.delta_cents=p.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings j JOIN money_accounts a ON a.id=j.account_id
          WHERE j.transaction_id=p.journal_id AND a.kind='ORDER_CLEARING' AND j.delta_cents=-p.amount_cents) THEN
        RAISE EXCEPTION 'Cash capture must match its journal';
      END IF;
      SELECT total_cents INTO total FROM orders WHERE id=p.order_id FOR UPDATE;
      SELECT sum(amount_cents) INTO captured FROM payments WHERE order_id=p.order_id;
      IF total IS NULL OR captured>total THEN RAISE EXCEPTION 'Cash captures exceed order total'; END IF;
      SELECT sum(amount_cents) INTO revision_captured FROM payments WHERE order_id=p.order_id AND order_revision<=p.order_revision;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=p.order_id AND e.revision=p.order_revision
        AND e.type='OrderCashCaptured' AND (e.payload->>'paymentId')::uuid=p.id
        AND (e.payload->>'amountCents')::numeric=p.amount_cents
        AND (e.payload->>'capturedCents')::numeric=revision_captured
        AND (e.payload->>'totalCents')::numeric=total
        AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'=CASE WHEN revision_captured=total THEN 'PAID' ELSE 'PARTIALLY_PAID' END) THEN
        RAISE EXCEPTION 'Cash capture needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER cash_capture_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_cash_capture();
    CREATE FUNCTION prevent_late_cash_capture_movement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM payments p WHERE p.id=NEW.payment_id AND p.created_txid=txid_current()
        AND p.command_id=NEW.command_id AND p.journal_id=NEW.journal_id) THEN
        RAISE EXCEPTION 'Cash capture movements belong to their new payment';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER cash_capture_movement_transaction BEFORE INSERT ON driver_cash_movements
      FOR EACH ROW WHEN(NEW.payload->>'type'='CASH_CAPTURED') EXECUTE FUNCTION prevent_late_cash_capture_movement();
  `.execute(db);
}
