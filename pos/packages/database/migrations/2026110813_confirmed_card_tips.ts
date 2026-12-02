import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='money_accounts'::regclass AND contype='c' LOOP
        EXECUTE format('ALTER TABLE money_accounts DROP CONSTRAINT %I',c.conname);
      END LOOP;
    END $$;
    ALTER TABLE money_accounts ADD CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE','ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD'));
    ALTER TABLE money_accounts ADD CHECK((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL)
      OR (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL)
      OR (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD') AND drawer_id IS NULL AND shift_id IS NULL));
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL'));
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS','CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP'));
    ALTER TABLE payments ALTER COLUMN shift_id DROP NOT NULL, ALTER COLUMN tendered_cents DROP NOT NULL, ALTER COLUMN change_cents DROP NOT NULL;
    ALTER TABLE payments ADD COLUMN tip_cents bigint NOT NULL DEFAULT 0 CHECK(tip_cents BETWEEN 0 AND 9007199254740991),
      ADD COLUMN provider_account_id text, ADD COLUMN provider_ref text;
    ALTER TABLE payments DROP CONSTRAINT payments_tender_type_check;
    ALTER TABLE payments ADD CONSTRAINT payments_tender_shape CHECK(
      (tender_type='CASH' AND shift_id IS NOT NULL AND tendered_cents IS NOT NULL AND change_cents IS NOT NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CARD_PRESENT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND provider_account_id IS NOT NULL AND length(provider_account_id) BETWEEN 1 AND 128
        AND provider_ref IS NOT NULL AND length(provider_ref) BETWEEN 1 AND 128 AND amount_cents+tip_cents<=9007199254740991));
    ALTER TABLE payments ADD FOREIGN KEY(location_id,command_id) REFERENCES money_commands(location_id,id) DEFERRABLE INITIALLY DEFERRED;
    CREATE UNIQUE INDEX captured_card_source ON payments(provider_account_id,provider_ref) WHERE tender_type='CARD_PRESENT';
    CREATE UNIQUE INDEX driver_tip_source_once ON driver_cash_movements(payment_id) WHERE payment_id IS NOT NULL;
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL
        AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb),false));
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type' NOT IN ('CASH_CAPTURED','VARIANCE_ACCEPTED','CARD_TIP_EARNED')) EXECUTE FUNCTION validate_cash_movement();
    DROP TRIGGER cash_capture_consistency ON payments;
    CREATE CONSTRAINT TRIGGER cash_capture_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CASH') EXECUTE FUNCTION validate_cash_capture();
    CREATE FUNCTION validate_confirmed_card() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; total numeric; captured numeric; revision_captured numeric;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF NEW.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'RECORD_CARD_CAPTURE'
        OR c.shift_id IS NOT NULL OR c.request->>'status' IS DISTINCT FROM 'CAPTURED'
        OR c.request->>'type' IS DISTINCT FROM c.type OR (c.request->>'orderId')::uuid IS DISTINCT FROM NEW.order_id
        OR (c.request->>'amountCents')::numeric IS DISTINCT FROM NEW.amount_cents
        OR (c.request->>'tipCents')::numeric IS DISTINCT FROM NEW.tip_cents
        OR c.request->>'providerAccountId' IS DISTINCT FROM NEW.provider_account_id OR c.request->>'providerRef' IS DISTINCT FROM NEW.provider_ref
        OR (c.request->>'expectedRevision')::integer+1 IS DISTINCT FROM NEW.order_revision
        OR (c.request->>'capturedAt')::timestamptz IS DISTINCT FROM NEW.captured_at THEN
        RAISE EXCEPTION 'Card capture must match its verified source receipt';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_id=NEW.id AND j.source_type='CARD_CAPTURED'
        AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>(CASE WHEN NEW.tip_cents>0 THEN 3 ELSE 2 END)
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='PROCESSOR_CLEARING' AND p.delta_cents=NEW.amount_cents+NEW.tip_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='ORDER_CLEARING' AND p.delta_cents=-NEW.amount_cents)
        OR (NEW.tip_cents>0 AND NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='TIPS_HELD' AND p.delta_cents=-NEW.tip_cents)) THEN
        RAISE EXCEPTION 'Card capture must match its journal';
      END IF;
      SELECT total_cents INTO total FROM orders WHERE id=NEW.order_id FOR UPDATE;
      SELECT sum(amount_cents) INTO captured FROM payments WHERE order_id=NEW.order_id;
      SELECT sum(amount_cents) INTO revision_captured FROM payments WHERE order_id=NEW.order_id AND order_revision<=NEW.order_revision;
      IF total IS NULL OR captured>total THEN RAISE EXCEPTION 'Card captures exceed order total'; END IF;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision AND e.type='OrderCardCaptured'
        AND (e.payload->>'paymentId')::uuid=NEW.id AND (e.payload->>'amountCents')::numeric=NEW.amount_cents
        AND (e.payload->>'tipCents')::numeric=NEW.tip_cents AND (e.payload->>'capturedCents')::numeric=revision_captured
        AND (e.payload->>'totalCents')::numeric=total AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'=CASE WHEN revision_captured=total THEN 'PAID' ELSE 'PARTIALLY_PAID' END) THEN
        RAISE EXCEPTION 'Card capture needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER confirmed_card_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CARD_PRESENT') EXECUTE FUNCTION validate_confirmed_card();
    CREATE FUNCTION validate_earned_card_tip() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; p payments%ROWTYPE;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      IF c.created_txid<>txid_current() OR c.type<>'ALLOCATE_CARD_TIP' OR p.tender_type<>'CARD_PRESENT' OR p.tip_cents<=0
        OR NEW.recorded_at<>c.recorded_at OR c.request->>'type' IS DISTINCT FROM c.type
        OR (c.request->>'paymentId')::uuid IS DISTINCT FROM p.id OR (c.request->>'shiftId')::uuid IS DISTINCT FROM NEW.shift_id
        OR (c.request->>'orderId')::uuid IS DISTINCT FROM p.order_id OR (c.request->>'amountCents')::numeric IS DISTINCT FROM p.tip_cents
        OR NEW.payload IS DISTINCT FROM jsonb_build_object('type','CARD_TIP_EARNED','paymentId',p.id,'orderId',p.order_id,'amountCents',p.tip_cents)
        OR NOT EXISTS(SELECT 1 FROM delivery_run_stops s JOIN delivery_runs r ON r.id=s.run_id
          WHERE s.order_id=p.order_id AND r.shift_id=NEW.shift_id AND r.employee_id=NEW.driver_id
          AND s.delivered_at IS NOT NULL AND s.failed_at IS NULL AND s.resolved_at IS NULL)
        OR NOT EXISTS(SELECT 1 FROM driver_cash_states s WHERE s.shift_id=NEW.shift_id AND s.settled_at IS NULL
          AND s.version>=(c.request->>'expectedVersion')::integer+1) THEN
        RAISE EXCEPTION 'Earned tip must match its captured source and successful driver';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_id=p.id AND j.source_type='CARD_TIP_EARNED'
        AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings j JOIN money_accounts a ON a.id=j.account_id WHERE j.transaction_id=NEW.journal_id
          AND a.kind='TIPS_HELD' AND j.delta_cents=p.tip_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings j JOIN money_accounts a ON a.id=j.account_id WHERE j.transaction_id=NEW.journal_id
          AND a.kind='DRIVER_TIPS_PAYABLE' AND a.shift_id=NEW.shift_id AND j.delta_cents=-p.tip_cents) THEN
        RAISE EXCEPTION 'Earned tip must match its liability transfer';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER earned_card_tip_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type'='CARD_TIP_EARNED') EXECUTE FUNCTION validate_earned_card_tip();
  `.execute(db);
}
