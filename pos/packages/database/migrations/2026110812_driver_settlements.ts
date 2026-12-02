import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE driver_settlements (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, shift_id uuid NOT NULL UNIQUE,
      command_id uuid NOT NULL UNIQUE, journal_id uuid UNIQUE, summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
      settled_at timestamptz NOT NULL, created_txid bigint NOT NULL DEFAULT txid_current(),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_cash_states(location_id,shift_id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,command_id,shift_id) REFERENCES money_commands(location_id,id,shift_id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id)
    );
    CREATE TRIGGER driver_settlements_append_only BEFORE UPDATE OR DELETE ON driver_settlements FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_amount, DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_amount CHECK(COALESCE(
      (payload->>'type'<>'VARIANCE_ACCEPTED' AND jsonb_typeof(payload->'amountCents')='number'
        AND (payload->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991
        AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric)) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND jsonb_typeof(payload->'deltaCents')='number'
        AND (payload->>'deltaCents')::numeric BETWEEN -9007199254740991 AND 9007199254740991
        AND (payload->>'deltaCents')::numeric<>0
        AND (payload->>'deltaCents')::numeric=trunc((payload->>'deltaCents')::numeric)),false));
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL
        AND payload - 'type' - 'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload - 'type' - 'amountCents' - 'drawerId'='{}'::jsonb) OR
      (payload->>'type'='CASH_CAPTURED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL
        AND payload - 'type' - 'amountCents' - 'paymentId' - 'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload - 'type' - 'deltaCents' - 'reason'='{}'::jsonb),false));
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type' NOT IN ('CASH_CAPTURED','VARIANCE_ACCEPTED')) EXECUTE FUNCTION validate_cash_movement();
    CREATE FUNCTION validate_driver_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; bank numeric; captured numeric; handed numeric; declared numeric; variance numeric; driver uuid;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT employee_id INTO STRICT driver FROM driver_shifts WHERE id=NEW.shift_id;
      SELECT COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='BANK_ISSUED'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_CAPTURED'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_HANDED_IN'),0),
        COALESCE(sum((payload->>'amountCents')::numeric) FILTER(WHERE payload->>'type'='CASH_TIPS_DECLARED'),0)
        INTO bank,captured,handed,declared FROM driver_cash_movements WHERE shift_id=NEW.shift_id;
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
        OR (NEW.summary->>'cardTipsEarnedCents')::numeric IS DISTINCT FROM 0
        OR (NEW.summary->>'cardTipsPaidCents')::numeric IS DISTINCT FROM 0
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
    CREATE CONSTRAINT TRIGGER driver_settlement_consistency AFTER INSERT ON driver_settlements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_driver_settlement();
    CREATE FUNCTION prevent_late_settlement_movement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM driver_settlements s WHERE s.command_id=NEW.command_id AND s.shift_id=NEW.shift_id
        AND s.journal_id=NEW.journal_id AND s.created_txid=txid_current() AND s.settled_at=NEW.recorded_at) THEN
        RAISE EXCEPTION 'Variance movements belong to their new settlement';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER settlement_movement_transaction BEFORE INSERT ON driver_cash_movements
      FOR EACH ROW WHEN(NEW.payload->>'type'='VARIANCE_ACCEPTED') EXECUTE FUNCTION prevent_late_settlement_movement();
    CREATE FUNCTION require_settlement_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.settled_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_settlements s WHERE s.shift_id=NEW.shift_id AND s.settled_at=NEW.settled_at) THEN
        RAISE EXCEPTION 'Settled cash state needs its immutable settlement history';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER settled_cash_history AFTER INSERT OR UPDATE ON driver_cash_states
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_settlement_history();
    CREATE FUNCTION prevent_settled_cash_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.settled_at IS NOT NULL THEN RAISE EXCEPTION 'Settled cash state is immutable'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER settled_cash_immutable BEFORE UPDATE OR DELETE ON driver_cash_states
      FOR EACH ROW EXECUTE FUNCTION prevent_settled_cash_change();
    CREATE FUNCTION prevent_settled_cash_movement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS(SELECT 1 FROM driver_cash_states s WHERE s.shift_id=NEW.shift_id AND s.settled_at IS NOT NULL)
        AND NOT (NEW.payload->>'type'='VARIANCE_ACCEPTED' AND EXISTS(SELECT 1 FROM driver_settlements s
          WHERE s.command_id=NEW.command_id AND s.created_txid=txid_current())) THEN
        RAISE EXCEPTION 'Settled cash history cannot receive new movements';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER settled_cash_movement_guard BEFORE INSERT ON driver_cash_movements
      FOR EACH ROW EXECUTE FUNCTION prevent_settled_cash_movement();
  `.execute(db);
}
