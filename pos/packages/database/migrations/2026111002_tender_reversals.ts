import { sql, type Kysely } from 'kysely';

/**
 * M6-T06b: a payment staff recorded (M6-T06) can be undone in full: pressed the wrong
 * button, recorded by mistake, or the money was given back. Payments stay append-only, so
 * the undo is its own row: the same kind of payment with the amount negative, pointing at the
 * payment it takes back (`reverses_payment_id`, at most one per payment). Every existing sum
 * of an order's payments therefore already gives what is still paid.
 *
 * A reversal row is written only with its command (REVERSE_TENDER), a two-line journal
 * (TENDER_REVERSED: the register or card-terminal account minus, ORDER_CLEARING plus), the
 * order event (OrderPaymentReversed), the new revision and an audit row (TENDER_UNDONE),
 * checked at commit by `validate_tender_reversal`. Only payments recorded at the counter can be undone: never
 * driver cash (it is in the driver's settlement) and never a card the hub's own reader took.
 */
// rollback-safe: the schema stays usable by the previous release: one nullable column, one journal source and one command type it never writes, the amount check only gains negative amounts on reversal rows, and the recorded-payment trigger keeps its rules for every row that is not a reversal. As with 2026111001, DATA written by this release (an undone payment and its order event) is not readable by the previous one: fix forward.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- "If not exists": down() keeps the column and its link (they say which payment each
    -- reversal took back), so up() must run again on such a database.
    ALTER TABLE payments ADD COLUMN IF NOT EXISTS reverses_payment_id uuid;
    DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='payments_reverses_fk' AND conrelid='payments'::regclass) THEN
        ALTER TABLE payments ADD CONSTRAINT payments_reverses_fk
          FOREIGN KEY(location_id,reverses_payment_id) REFERENCES payments(location_id,id);
      END IF;
    END $$;
    CREATE UNIQUE INDEX IF NOT EXISTS payment_reversed_once ON payments(reverses_payment_id) WHERE reverses_payment_id IS NOT NULL;
    ALTER TABLE payments DROP CONSTRAINT payments_amount_cents_check;
    ALTER TABLE payments ADD CONSTRAINT payments_amount_cents_check CHECK(
      (reverses_payment_id IS NULL AND amount_cents BETWEEN 1 AND 9007199254740991) OR
      (reverses_payment_id IS NOT NULL AND amount_cents BETWEEN -9007199254740991 AND -1
        AND shift_id IS NULL AND tender_type IN ('CASH','CARD_EXTERNAL') AND tip_cents=0));
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED',
      'CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL','CARD_REFUNDED',
      'COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED','TENDER_REVERSED'));
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS',
      'CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP','RECORD_TENDER','REVERSE_TENDER'));
    DROP TRIGGER recorded_tender_consistency ON payments;
    CREATE CONSTRAINT TRIGGER recorded_tender_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN(NEW.reverses_payment_id IS NULL AND ((NEW.tender_type='CASH' AND NEW.shift_id IS NULL) OR NEW.tender_type='CARD_EXTERNAL'))
      EXECUTE FUNCTION validate_recorded_tender();
    CREATE FUNCTION validate_tender_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; p payments%ROWTYPE; total numeric; captured numeric; account text;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT * INTO p FROM payments WHERE id=NEW.reverses_payment_id;
      -- Only a whole payment that staff recorded at the counter, on the same order, as the same kind.
      IF p.id IS NULL OR p.reverses_payment_id IS NOT NULL OR p.shift_id IS NOT NULL
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL') OR p.order_id<>NEW.order_id OR p.location_id<>NEW.location_id
        OR NEW.tender_type<>p.tender_type OR NEW.amount_cents<>-p.amount_cents
        OR NEW.order_revision<=p.order_revision
        OR (NEW.tender_type='CASH' AND (NEW.tendered_cents IS DISTINCT FROM NEW.amount_cents OR NEW.change_cents IS DISTINCT FROM 0)) THEN
        RAISE EXCEPTION 'An undo takes back one whole recorded payment of the same order';
      END IF;
      IF NEW.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'REVERSE_TENDER'
        OR c.shift_id IS NOT NULL OR c.request->>'type' IS DISTINCT FROM c.type
        OR (c.request->>'paymentId')::uuid IS DISTINCT FROM p.id
        OR (c.request->>'orderId')::uuid IS DISTINCT FROM NEW.order_id
        OR (c.request->>'expectedRevision')::integer+1 IS DISTINCT FROM NEW.order_revision
        OR NOT COALESCE(c.request->>'reason' IN ('WRONG_BUTTON','NOT_PAID','MONEY_RETURNED'),false)
        OR NEW.captured_at<>c.recorded_at THEN
        RAISE EXCEPTION 'An undo must match its command';
      END IF;
      account:=CASE WHEN p.tender_type='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_type='TENDER_REVERSED'
        AND j.source_id=NEW.id AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind=account AND g.delta_cents=NEW.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind='ORDER_CLEARING' AND g.delta_cents=-NEW.amount_cents) THEN
        RAISE EXCEPTION 'An undo must match its journal';
      END IF;
      SELECT total_cents INTO total FROM orders WHERE id=NEW.order_id FOR UPDATE;
      SELECT COALESCE(sum(amount_cents),0) INTO captured FROM payments WHERE order_id=NEW.order_id;
      IF total IS NULL OR captured<0 OR captured>=total THEN
        RAISE EXCEPTION 'An undo must leave a balance due'; END IF;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
        AND e.type='OrderPaymentReversed' AND (e.payload->>'paymentId')::uuid=p.id
        AND (e.payload->>'reversalId')::uuid=NEW.id
        AND (e.payload->>'amountCents')::numeric=p.amount_cents
        AND (e.payload->>'capturedCents')::numeric=captured
        AND (e.payload->>'totalCents')::numeric=total
        AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'=CASE WHEN captured=0 THEN 'UNPAID' ELSE 'PARTIALLY_PAID' END
        AND r.snapshot->>'fulfillmentStatus' NOT IN ('DRAFT','COMPLETED')) THEN
        RAISE EXCEPTION 'An undo needs its matching order event and revision';
      END IF;
      -- Who took it back and why is always on record, by the employee of the command.
      IF NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.location_id=NEW.location_id AND l.action='TENDER_UNDONE'
        AND l.target_type='payment' AND l.target_id=p.id::text AND l.actor_employee_id=c.actor_id
        AND l.details->>'reversalId'=NEW.id::text) THEN
        RAISE EXCEPTION 'An undo needs its audit record';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER tender_reversal_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.reverses_payment_id IS NOT NULL)
      EXECUTE FUNCTION validate_tender_reversal();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER tender_reversal_consistency ON payments;
    DROP FUNCTION validate_tender_reversal();
    DROP TRIGGER recorded_tender_consistency ON payments;
    CREATE CONSTRAINT TRIGGER recorded_tender_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN((NEW.tender_type='CASH' AND NEW.shift_id IS NULL) OR NEW.tender_type='CARD_EXTERNAL')
      EXECUTE FUNCTION validate_recorded_tender();
    -- Rows written meanwhile stay (append-only): the old checks come back for new rows only.
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS',
      'CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP','RECORD_TENDER')) NOT VALID;
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED',
      'CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL','CARD_REFUNDED',
      'COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED')) NOT VALID;
    -- The column, its foreign key and its unique index stay: they say which payment each
    -- reversal row took back, and dropping them would lose that. New reversals are refused.
    ALTER TABLE payments DROP CONSTRAINT payments_amount_cents_check;
    ALTER TABLE payments ADD CONSTRAINT payments_amount_cents_check CHECK(amount_cents BETWEEN 1 AND 9007199254740991) NOT VALID;
  `.execute(db);
}
