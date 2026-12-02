import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_cash_movements ADD UNIQUE(location_id,id,shift_id);
    CREATE TABLE driver_tip_allocations (
      location_id uuid NOT NULL, shift_id uuid NOT NULL, payout_entry_id uuid NOT NULL, tip_entry_id uuid NOT NULL,
      amount_cents bigint NOT NULL CHECK(amount_cents BETWEEN 1 AND 9007199254740991),
      PRIMARY KEY(payout_entry_id,tip_entry_id),
      FOREIGN KEY(location_id,payout_entry_id,shift_id) REFERENCES driver_cash_movements(location_id,id,shift_id),
      FOREIGN KEY(location_id,tip_entry_id,shift_id) REFERENCES driver_cash_movements(location_id,id,shift_id)
    );
    CREATE INDEX driver_tip_paid_amounts ON driver_tip_allocations(tip_entry_id);
    CREATE TRIGGER tip_allocations_append_only BEFORE UPDATE OR DELETE ON driver_tip_allocations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_amount, DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_amount CHECK(COALESCE(
      (payload->>'type'='CARD_TIP_PAID' AND jsonb_typeof(payload->'allocations')='array' AND jsonb_array_length(payload->'allocations') BETWEEN 1 AND 100) OR
      (payload->>'type' NOT IN ('VARIANCE_ACCEPTED','CARD_TIP_PAID') AND jsonb_typeof(payload->'amountCents')='number'
        AND (payload->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991 AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric)) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND jsonb_typeof(payload->'deltaCents')='number'
        AND (payload->>'deltaCents')::numeric BETWEEN -9007199254740991 AND 9007199254740991
        AND (payload->>'deltaCents')::numeric<>0 AND (payload->>'deltaCents')::numeric=trunc((payload->>'deltaCents')::numeric)),false));
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb) OR
      (payload->>'type'='CARD_TIP_PAID' AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'drawerId'-'allocations'='{}'::jsonb),false));
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type' NOT IN ('CASH_CAPTURED','VARIANCE_ACCEPTED','CARD_TIP_EARNED','CARD_TIP_PAID')) EXECUTE FUNCTION validate_cash_movement();
    CREATE FUNCTION guard_tip_allocation_source() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM driver_cash_movements m JOIN money_commands c ON c.id=m.command_id
        WHERE m.id=NEW.payout_entry_id AND m.payload->>'type'='CARD_TIP_PAID' AND c.created_txid=txid_current()
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(m.payload->'allocations') a
          WHERE (a->>'tipEntryId')::uuid=NEW.tip_entry_id AND (a->>'amountCents')::numeric=NEW.amount_cents)) THEN
        RAISE EXCEPTION 'Tip allocations belong to their new payout';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER tip_allocation_source BEFORE INSERT ON driver_tip_allocations FOR EACH ROW EXECUTE FUNCTION guard_tip_allocation_source();
    CREATE FUNCTION populate_tip_allocations() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a jsonb;
    BEGIN
      FOR a IN SELECT value FROM jsonb_array_elements(NEW.payload->'allocations') LOOP
        IF NOT COALESCE(jsonb_typeof(a)='object' AND jsonb_typeof(a->'amountCents')='number'
          AND (a->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991
          AND (a->>'amountCents')::numeric=trunc((a->>'amountCents')::numeric)
          AND (a->>'tipEntryId')::uuid IS NOT NULL AND a-'tipEntryId'-'amountCents'='{}'::jsonb,false) THEN
          RAISE EXCEPTION 'Invalid tip allocation';
        END IF;
        INSERT INTO driver_tip_allocations(location_id,shift_id,payout_entry_id,tip_entry_id,amount_cents)
          VALUES(NEW.location_id,NEW.shift_id,NEW.id,(a->>'tipEntryId')::uuid,(a->>'amountCents')::bigint);
      END LOOP;
      RETURN NEW;
    END $$;
    CREATE TRIGGER create_tip_allocations AFTER INSERT ON driver_cash_movements
      FOR EACH ROW WHEN(NEW.payload->>'type'='CARD_TIP_PAID') EXECUTE FUNCTION populate_tip_allocations();
    CREATE FUNCTION validate_tip_payout() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; total numeric;
    BEGIN
      PERFORM 1 FROM locations WHERE id=NEW.location_id FOR UPDATE;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT sum(amount_cents) INTO total FROM driver_tip_allocations WHERE payout_entry_id=NEW.id;
      IF c.created_txid<>txid_current() OR c.type<>'PAY_CARD_TIPS' OR c.recorded_at<>NEW.recorded_at
        OR c.request->>'type' IS DISTINCT FROM c.type OR (c.request->>'shiftId')::uuid IS DISTINCT FROM NEW.shift_id
        OR NEW.payload IS DISTINCT FROM jsonb_build_object('type','CARD_TIP_PAID','drawerId',c.request->'drawerId','allocations',c.request->'allocations')
        OR total IS NULL OR total>9007199254740991
        OR (SELECT count(*) FROM driver_tip_allocations WHERE payout_entry_id=NEW.id)<>jsonb_array_length(NEW.payload->'allocations')
        OR EXISTS(SELECT 1 FROM driver_tip_allocations a JOIN driver_cash_movements earned ON earned.id=a.tip_entry_id
          WHERE a.payout_entry_id=NEW.id AND (earned.payload->>'type'<>'CARD_TIP_EARNED'
            OR (SELECT sum(p.amount_cents) FROM driver_tip_allocations p WHERE p.tip_entry_id=earned.id)>(earned.payload->>'amountCents')::numeric)) THEN
        RAISE EXCEPTION 'Payout must match its command and unpaid earned tips';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_id=c.id AND j.source_type='CARD_TIP_PAID'
        AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='DRIVER_TIPS_PAYABLE' AND a.shift_id=NEW.shift_id AND p.delta_cents=total)
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='DRAWER_CASH' AND a.drawer_id=NEW.drawer_id AND p.delta_cents=-total)
        OR (SELECT sum(p.delta_cents) FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE a.drawer_id=NEW.drawer_id)<0 THEN
        RAISE EXCEPTION 'Payout must match a funded drawer and tip liability journal';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER tip_payout_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type'='CARD_TIP_PAID') EXECUTE FUNCTION validate_tip_payout();
    CREATE OR REPLACE FUNCTION validate_driver_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; bank numeric; captured numeric; handed numeric; declared numeric; variance numeric; driver uuid; earned numeric; paid numeric;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT employee_id INTO STRICT driver FROM driver_shifts WHERE id=NEW.shift_id;
      SELECT COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='BANK_ISSUED'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_CAPTURED'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_HANDED_IN'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_TIPS_DECLARED'),0)
        INTO bank,captured,handed,declared FROM driver_cash_movements WHERE shift_id=NEW.shift_id;
      SELECT COALESCE(sum((payload->>'amountCents')::numeric),0) INTO earned FROM driver_cash_movements WHERE shift_id=NEW.shift_id AND payload->>'type'='CARD_TIP_EARNED';
      SELECT COALESCE(sum(amount_cents),0) INTO paid FROM driver_tip_allocations WHERE shift_id=NEW.shift_id;
      variance := handed-bank-captured;
      IF NEW.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'SETTLE'
        OR c.request->>'type' IS DISTINCT FROM 'SETTLE' OR (c.request->>'shiftId')::uuid IS DISTINCT FROM NEW.shift_id
        OR c.request->'receiptsReceived' IS DISTINCT FROM 'true'::jsonb OR c.request->'allCashReceived' IS DISTINCT FROM 'true'::jsonb
        OR (c.request->>'expectedBalanceCents')::numeric IS DISTINCT FROM -variance
        OR (NEW.summary->>'id')::uuid IS DISTINCT FROM NEW.id OR (NEW.summary->>'shiftId')::uuid IS DISTINCT FROM NEW.shift_id
        OR (NEW.summary->>'driverId')::uuid IS DISTINCT FROM driver OR (NEW.summary->>'approvedBy')::uuid IS DISTINCT FROM c.actor_id
        OR (NEW.summary->>'settledAt')::timestamptz IS DISTINCT FROM NEW.settled_at OR NEW.settled_at<>c.recorded_at
        OR NEW.summary->'receiptsReceived' IS DISTINCT FROM 'true'::jsonb OR NEW.summary->'allCashReceived' IS DISTINCT FROM 'true'::jsonb
        OR (NEW.summary->>'bankIssuedCents')::numeric IS DISTINCT FROM bank
        OR (NEW.summary->>'cashCapturedCents')::numeric IS DISTINCT FROM captured
        OR (NEW.summary->>'cashHandedInCents')::numeric IS DISTINCT FROM handed
        OR (NEW.summary->>'declaredCashTipsCents')::numeric IS DISTINCT FROM declared
        OR (NEW.summary->>'cardTipsEarnedCents')::numeric IS DISTINCT FROM earned
        OR (NEW.summary->>'cardTipsPaidCents')::numeric IS DISTINCT FROM paid OR earned<>paid
        OR (NEW.summary->>'varianceCents')::numeric IS DISTINCT FROM variance
        OR NOT EXISTS(SELECT 1 FROM driver_cash_states s WHERE s.shift_id=NEW.shift_id AND s.settled_at=NEW.settled_at
          AND s.version=(c.request->>'expectedVersion')::integer+1) THEN
        RAISE EXCEPTION 'Settlement must match the confirmed cash history and state';
      END IF;
      IF variance=0 THEN
        IF NEW.journal_id IS NOT NULL OR NEW.summary->>'varianceReason' IS NOT NULL
          OR EXISTS(SELECT 1 FROM driver_cash_movements WHERE command_id=c.id) THEN
          RAISE EXCEPTION 'Balanced settlement needs no variance movement';
        END IF;
      ELSE
        IF NEW.summary->>'varianceReason' IS DISTINCT FROM c.request->>'varianceReason'
          OR NOT EXISTS(SELECT 1 FROM driver_cash_movements m WHERE m.command_id=c.id AND m.journal_id=NEW.journal_id
            AND m.payload=jsonb_build_object('type','VARIANCE_ACCEPTED','deltaCents',variance,'reason',c.request->>'varianceReason'))
          OR NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_id=c.id AND j.source_type='CASH_VARIANCE'
            AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
          OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
          OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
            AND a.kind='DRIVER_CASH' AND a.shift_id=NEW.shift_id AND p.delta_cents=variance)
          OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
            AND a.kind='CASH_VARIANCE' AND p.delta_cents=-variance) THEN
          RAISE EXCEPTION 'Settlement variance must match its command, movement and journal';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}
