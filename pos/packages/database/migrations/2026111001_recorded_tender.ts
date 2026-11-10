import { sql, type Kysely } from 'kysely';

/**
 * M6-T06 (ADR-0014): staff record how an order was paid. The POS charges nothing in the
 * shop: cash goes into the register, cards are charged on the shop's own card terminal.
 * Two new kinds of payment row, both written only with their command, journal, order event
 * and revision in one transaction, checked at commit like every other payment:
 * - CASH with no driver shift: cash taken at the counter (REGISTER_CASH). Never for a
 *   delivery order, whose cash is the driver's.
 * - CARD_EXTERNAL: a card charged on the shop's terminal (EXTERNAL_CARD).
 * A recorded payment is always the whole balance due (the shop does not split checks). An
 * open card attempt of the hub's own reader already blocks it: the reservation trigger of
 * 2026110818 refuses payments plus reservations above the order total.
 * New permission PAYMENT_RECORD for cashiers, managers and the owner.
 */
// rollback-safe: the schema stays usable by the previous release: every check only gains values that release never writes (two account kinds, two journal sources, one command type, one tender type, counter cash without a shift), and the driver cash trigger keeps its rules for rows with a shift. The DATA is another matter: once a payment has been recorded, the previous release can read neither that order's new event (OrderExternalCardRecorded) nor export the sales journal for that day. After the first recorded payment, fix forward; do not roll the hub back past this release.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='money_accounts'::regclass AND contype='c' LOOP
        EXECUTE format('ALTER TABLE money_accounts DROP CONSTRAINT %I',c.conname);
      END LOOP;
    END $$;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_kind_check CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE',
      'ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD'));
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_owner_check CHECK((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL)
      OR (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL)
      OR (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD')
        AND drawer_id IS NULL AND shift_id IS NULL));
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED',
      'CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL','CARD_REFUNDED',
      'COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED'));
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS',
      'CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP','RECORD_TENDER'));
    ALTER TABLE payments DROP CONSTRAINT payments_tender_shape;
    ALTER TABLE payments ADD CONSTRAINT payments_tender_shape CHECK(
      (tender_type='CASH' AND tendered_cents IS NOT NULL AND change_cents IS NOT NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CARD_PRESENT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND provider_account_id IS NOT NULL AND length(provider_account_id) BETWEEN 1 AND 128
        AND provider_ref IS NOT NULL AND length(provider_ref) BETWEEN 1 AND 128 AND amount_cents+tip_cents<=9007199254740991) OR
      (tender_type='CARD_EXTERNAL' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL));
    DROP TRIGGER cash_capture_consistency ON payments;
    CREATE CONSTRAINT TRIGGER cash_capture_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CASH' AND NEW.shift_id IS NOT NULL)
      EXECUTE FUNCTION validate_cash_capture();
    CREATE FUNCTION validate_recorded_tender() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; total numeric; captured numeric; account text; source text; event text; tender text;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF NEW.tender_type='CASH' THEN
        account:='REGISTER_CASH'; source:='COUNTER_CASH_RECORDED'; event:='OrderCashCaptured'; tender:='CASH';
      ELSE
        account:='EXTERNAL_CARD'; source:='EXTERNAL_CARD_RECORDED'; event:='OrderExternalCardRecorded'; tender:='CREDIT';
      END IF;
      IF NEW.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'RECORD_TENDER'
        OR c.shift_id IS NOT NULL OR c.request->>'type' IS DISTINCT FROM c.type
        OR (c.request->>'orderId')::uuid IS DISTINCT FROM NEW.order_id
        OR c.request->>'tender' IS DISTINCT FROM tender
        OR (c.request->>'amountCents')::numeric IS DISTINCT FROM NEW.amount_cents
        OR (c.request->>'tenderedCents')::numeric IS DISTINCT FROM NEW.tendered_cents
        OR (c.request->>'expectedRevision')::integer+1 IS DISTINCT FROM NEW.order_revision
        OR NEW.captured_at<>c.recorded_at THEN
        RAISE EXCEPTION 'A recorded payment must match its command';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.source_type=source
        AND j.source_id=NEW.id AND j.created_txid=txid_current() AND j.actor_id=c.actor_id AND j.device_id=c.device_id)
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id
          WHERE p.transaction_id=NEW.journal_id AND a.kind=account AND p.delta_cents=NEW.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id
          WHERE p.transaction_id=NEW.journal_id AND a.kind='ORDER_CLEARING' AND p.delta_cents=-NEW.amount_cents) THEN
        RAISE EXCEPTION 'A recorded payment must match its journal';
      END IF;
      SELECT total_cents INTO total FROM orders WHERE id=NEW.order_id FOR UPDATE;
      SELECT sum(amount_cents) INTO captured FROM payments WHERE order_id=NEW.order_id;
      -- Always the whole balance: the order is paid in full by this payment.
      IF total IS NULL OR captured IS DISTINCT FROM total THEN
        RAISE EXCEPTION 'A recorded payment must pay the whole balance due'; END IF;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
        AND e.type=event AND (e.payload->>'paymentId')::uuid=NEW.id
        AND (e.payload->>'amountCents')::numeric=NEW.amount_cents
        AND (e.payload->>'capturedCents')::numeric=total
        AND (e.payload->>'totalCents')::numeric=total
        AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'='PAID'
        AND r.snapshot->>'fulfillmentStatus' NOT IN ('DRAFT','CANCELLED','COMPLETED')
        -- Delivery cash is the driver's: it is collected on the shift, never at the counter.
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY')) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER recorded_tender_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN((NEW.tender_type='CASH' AND NEW.shift_id IS NULL) OR NEW.tender_type='CARD_EXTERNAL')
      EXECUTE FUNCTION validate_recorded_tender();
    UPDATE roles SET permissions = permissions || '["PAYMENT_RECORD"]'::jsonb
      WHERE id IN ('OWNER','MANAGER','CASHIER') AND NOT permissions @> '["PAYMENT_RECORD"]'::jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE roles SET permissions = permissions - 'PAYMENT_RECORD';
    DROP TRIGGER recorded_tender_consistency ON payments;
    DROP FUNCTION validate_recorded_tender();
    DROP TRIGGER cash_capture_consistency ON payments;
    CREATE CONSTRAINT TRIGGER cash_capture_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CASH') EXECUTE FUNCTION validate_cash_capture();
    -- Payments, journals and commands are append-only: rows recorded meanwhile stay, so the
    -- old checks come back for new rows only.
    ALTER TABLE payments DROP CONSTRAINT payments_tender_shape;
    ALTER TABLE payments ADD CONSTRAINT payments_tender_shape CHECK(
      (tender_type='CASH' AND shift_id IS NOT NULL AND tendered_cents IS NOT NULL AND change_cents IS NOT NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CARD_PRESENT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND provider_account_id IS NOT NULL AND length(provider_account_id) BETWEEN 1 AND 128
        AND provider_ref IS NOT NULL AND length(provider_ref) BETWEEN 1 AND 128 AND amount_cents+tip_cents<=9007199254740991)) NOT VALID;
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS',
      'CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP')) NOT VALID;
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED',
      'CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL','CARD_REFUNDED')) NOT VALID;
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_owner_check;
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_kind_check;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_kind_check CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE',
      'ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD')) NOT VALID;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_owner_check CHECK((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL)
      OR (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL)
      OR (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD') AND drawer_id IS NULL AND shift_id IS NULL)) NOT VALID;
  `.execute(db);
}
