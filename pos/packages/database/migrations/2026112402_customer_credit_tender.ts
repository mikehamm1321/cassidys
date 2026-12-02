import { sql, type Kysely } from 'kysely';

/**
 * ADR-0019 (owner, 2026-11-24: "Full payment"): the credit on a customer's file pays for an
 * order. A third recorded tender beside Cash (CASH without a driver shift) and Credit
 * (CARD_EXTERNAL): `CUSTOMER_CREDIT`. It is written exactly as those are (money command,
 * two-line journal, payment row, order event and revision, in one transaction), plus one
 * entry in the credit ledger of 2026112401 (USE), and taken back the same way (a reversal row
 * plus a RETURN entry). The database checks each set at commit.
 *
 * What changes, each in the latest definition of its check, trigger or function:
 * - `payments_tender_shape` (2026111001): a fourth arm, shaped as CARD_EXTERNAL's.
 * - `payments_amount_cents_check` (2026111002): a reversal row may be of this kind.
 * - `money_accounts` (2026111001): the account `CUSTOMER_CREDIT_REDEEMED`, a shop-level
 *   control account like EXTERNAL_CARD (no drawer, no shift).
 * - `journal_transactions.source_type` (2026111006): `CUSTOMER_CREDIT_RECORDED`.
 * - `recorded_tender_consistency` (2026111002): its WHEN lists the new kind. A kind it does not
 *   list is not checked at all, so this line is what makes the rest apply.
 * - `validate_recorded_tender` (2026112302): the account, source, event and command tender are
 *   chosen three ways (never "cash, otherwise card" for credit), and a payment by credit needs
 *   its ledger entry: USE, this payment row, this order, the order's own customer, the same
 *   amount. Every rule for Cash and Credit reads as before; delivery cash stays a cash rule.
 * - `validate_tender_reversal` (2026112202): admits the kind, posts its undo to
 *   `CUSTOMER_CREDIT_REDEEMED` (never the card account), and needs the RETURN entry for the
 *   reversal row, on the file the credit came from.
 * - `validate_tender_refund` (2026112303): a refund of a Cash or Credit payment is no longer
 *   refused because another payment of the order is by customer credit. A payment by credit
 *   itself is still never refunded (`tender_refunds.tender` stays Cash or Credit).
 * `validate_tender_correction` (2026111004) is unchanged: it looks only at the corrected
 * payment, which must be Cash or Credit.
 */
// rollback-safe: the schema stays usable by the previous release: each check only gains a value that release never writes (one tender type, one account kind, one journal source), the trigger's WHEN only gains that tender type, and the three trigger functions keep every rule for Cash and Credit rows (two allow more: an undo of the new kind, and a refund beside it). The DATA is another matter: once a payment by customer credit has been recorded, the previous release cannot read that order's payment event (OrderCustomerCreditRecorded), counts the payment as a card in its day's reports, and cannot export that day's journal. After the first such payment, fix forward; do not roll the hub back past this release (ADR-0019).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE payments DROP CONSTRAINT payments_tender_shape;
    ALTER TABLE payments ADD CONSTRAINT payments_tender_shape CHECK(
      (tender_type='CASH' AND tendered_cents IS NOT NULL AND change_cents IS NOT NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CARD_PRESENT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND provider_account_id IS NOT NULL AND length(provider_account_id) BETWEEN 1 AND 128
        AND provider_ref IS NOT NULL AND length(provider_ref) BETWEEN 1 AND 128 AND amount_cents+tip_cents<=9007199254740991) OR
      (tender_type='CARD_EXTERNAL' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CUSTOMER_CREDIT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL));
    ALTER TABLE payments DROP CONSTRAINT payments_amount_cents_check;
    ALTER TABLE payments ADD CONSTRAINT payments_amount_cents_check CHECK(
      (reverses_payment_id IS NULL AND amount_cents BETWEEN 1 AND 9007199254740991) OR
      (reverses_payment_id IS NOT NULL AND amount_cents BETWEEN -9007199254740991 AND -1
        AND shift_id IS NULL AND tender_type IN ('CASH','CARD_EXTERNAL','CUSTOMER_CREDIT') AND tip_cents=0));
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_kind_check;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_kind_check CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE',
      'ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD',
      'CUSTOMER_CREDIT_REDEEMED'));
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_owner_check;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_owner_check CHECK((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL)
      OR (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL)
      OR (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD',
        'CUSTOMER_CREDIT_REDEEMED') AND drawer_id IS NULL AND shift_id IS NULL));
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN
      ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID',
       'CASH_VARIANCE','REVERSAL','CARD_REFUNDED','COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED','TENDER_REVERSED','TENDER_CORRECTED','TENDER_REFUNDED',
       'CUSTOMER_CREDIT_RECORDED'));
    DROP TRIGGER recorded_tender_consistency ON payments;
    CREATE CONSTRAINT TRIGGER recorded_tender_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN(NEW.reverses_payment_id IS NULL AND ((NEW.tender_type='CASH' AND NEW.shift_id IS NULL)
        OR NEW.tender_type IN ('CARD_EXTERNAL','CUSTOMER_CREDIT')))
      EXECUTE FUNCTION validate_recorded_tender();
    CREATE OR REPLACE FUNCTION validate_recorded_tender() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; total numeric; captured numeric; account text; source text; event text; tender text;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF NEW.tender_type='CASH' THEN
        account:='REGISTER_CASH'; source:='COUNTER_CASH_RECORDED'; event:='OrderCashCaptured'; tender:='CASH';
      ELSIF NEW.tender_type='CUSTOMER_CREDIT' THEN
        account:='CUSTOMER_CREDIT_REDEEMED'; source:='CUSTOMER_CREDIT_RECORDED'; event:='OrderCustomerCreditRecorded'; tender:='CUSTOMER_CREDIT';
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
      IF total IS NULL OR captured IS NULL OR NEW.amount_cents<=0 OR captured>total THEN
        RAISE EXCEPTION 'Recorded payments cannot pass the order total'; END IF;
      IF c.request ? 'dueCents' THEN
        -- A part of a split: its command names the balance that was due before it.
        IF jsonb_typeof(c.request->'dueCents') IS DISTINCT FROM 'number'
          OR (c.request->>'dueCents')::numeric IS DISTINCT FROM total-(captured-NEW.amount_cents) THEN
          RAISE EXCEPTION 'A part payment must name the balance due before it'; END IF;
        -- A card payment the hub's own reader is running holds part of the balance. The
        -- whole-balance rule made the reservation check refuse a payment beside it; a part
        -- would slip under that check, so it is refused here.
        IF EXISTS(SELECT 1 FROM payment_attempts a WHERE a.order_id=NEW.order_id AND a.state='RESERVED') THEN
          RAISE EXCEPTION 'A part payment cannot be recorded beside a card payment in progress'; END IF;
      ELSIF captured IS DISTINCT FROM total THEN
        -- Not said to be a part: the order is paid in full by this payment.
        RAISE EXCEPTION 'A recorded payment must pay the whole balance due';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
        AND e.type=event AND (e.payload->>'paymentId')::uuid=NEW.id
        AND (e.payload->>'amountCents')::numeric=NEW.amount_cents
        AND (e.payload->>'capturedCents')::numeric=captured
        AND (e.payload->>'totalCents')::numeric=total
        AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'=CASE WHEN captured=total THEN 'PAID' ELSE 'PARTIALLY_PAID' END
        AND r.snapshot->>'fulfillmentStatus' NOT IN ('DRAFT','CANCELLED','COMPLETED')
        -- Q-88: delivery cash is the driver's once the order is on a run that is out. Until the
        -- driver has left (planned or not) the counter may take it.
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY'
          OR NOT EXISTS(SELECT 1 FROM delivery_run_stops s WHERE s.location_id=NEW.location_id
                    AND s.order_id=NEW.order_id AND s.active))) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      -- ADR-0019: a payment by customer credit is the credit leaving the file of the order's
      -- own customer: exactly one ledger entry (USE) for this payment row, this order, that
      -- customer, for the same amount. An order without a customer cannot be paid this way.
      IF NEW.tender_type='CUSTOMER_CREDIT' AND (SELECT count(*) FROM customer_credit_entries e
        JOIN orders o ON o.id=NEW.order_id AND o.location_id=NEW.location_id
        WHERE e.payment_id=NEW.id AND e.kind='USE' AND e.location_id=NEW.location_id
          AND e.order_id=NEW.order_id AND e.customer_id=o.customer_id AND e.cents=-NEW.amount_cents)<>1 THEN
        RAISE EXCEPTION 'A payment by customer credit needs its ledger entry for the customer of its order';
      END IF;
      RETURN NEW;
    END $$;
    CREATE OR REPLACE FUNCTION validate_tender_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; p payments%ROWTYPE; total numeric; captured numeric; account text;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT * INTO p FROM payments WHERE id=NEW.reverses_payment_id;
      -- Only a whole payment that staff recorded at the counter, on the same order, as the same kind.
      IF p.id IS NULL OR p.reverses_payment_id IS NOT NULL
        -- Q-81: driver cash only as money given back from the drawer, after the driver was
        -- cashed out, on a cancelled order.
        OR (p.shift_id IS NOT NULL AND NOT (p.tender_type='CASH'
          AND c.request->>'reason' IS NOT DISTINCT FROM 'MONEY_RETURNED'
          AND EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL)
          AND EXISTS(SELECT 1 FROM order_revisions r WHERE r.order_id=NEW.order_id
            AND r.revision=NEW.order_revision AND r.snapshot->>'fulfillmentStatus'='CANCELLED')))
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL','CUSTOMER_CREDIT') OR p.order_id<>NEW.order_id OR p.location_id<>NEW.location_id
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
      account:=CASE WHEN p.tender_type='CASH' THEN 'REGISTER_CASH'
        WHEN p.tender_type='CUSTOMER_CREDIT' THEN 'CUSTOMER_CREDIT_REDEEMED' ELSE 'EXTERNAL_CARD' END;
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
      -- ADR-0019: taking back a payment by customer credit puts the credit back on the file it
      -- came from: exactly one ledger entry (RETURN) for this reversal row, this order, the
      -- customer of the payment's own USE entry, for the amount returned.
      IF p.tender_type='CUSTOMER_CREDIT' AND (SELECT count(*) FROM customer_credit_entries e
        JOIN customer_credit_entries u ON u.payment_id=p.id AND u.kind='USE'
        WHERE e.payment_id=NEW.id AND e.kind='RETURN' AND e.location_id=NEW.location_id
          AND e.order_id=NEW.order_id AND e.customer_id=u.customer_id AND e.cents=-NEW.amount_cents)<>1 THEN
        RAISE EXCEPTION 'An undo of a payment by customer credit needs its ledger entry that puts the credit back';
      END IF;
      RETURN NEW;
    END $$;
    CREATE OR REPLACE FUNCTION validate_tender_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE current_order orders%ROWTYPE; p payments%ROWTYPE; c money_commands%ROWTYPE; prior jsonb; current_snapshot jsonb;
      effective text; refunded numeric; captured numeric; remaining numeric; status text; from_driver boolean;
    BEGIN
      SELECT * INTO current_order FROM orders WHERE id=NEW.order_id AND location_id=NEW.location_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Refund order is outside its location'; END IF;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      -- Q-89: the payment's driver is not cashed out, so its cash is still in the driver's hand
      -- and the refund comes off what the driver hands in.
      from_driver := p.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL);
      IF p.location_id IS DISTINCT FROM NEW.location_id OR p.order_id IS DISTINCT FROM NEW.order_id
        -- Q-81: driver cash from the drawer once its driver was cashed out. Q-89: before that,
        -- off what the driver hands in, and only cash.
        OR (from_driver AND p.tender_type<>'CASH')
        OR p.reverses_payment_id IS NOT NULL OR p.amount_cents<=0 OR p.tip_cents IS DISTINCT FROM 0
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL') OR p.order_revision>=NEW.order_revision
        OR EXISTS(SELECT 1 FROM payments WHERE reverses_payment_id=p.id)
        OR EXISTS(SELECT 1 FROM card_refunds WHERE payment_id=p.id)
        OR EXISTS(SELECT 1 FROM payments x WHERE x.order_id=NEW.order_id AND
          -- ADR-0019: another payment of the order may be by customer credit (it is put back by
          -- an undo or a cancel, never refunded); the refunded payment itself stays Cash or Credit.
          (x.tender_type NOT IN ('CASH','CARD_EXTERNAL','CUSTOMER_CREDIT')
            -- A register refund still waits for every driver on the order to be cashed out.
            OR (NOT from_driver AND x.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=x.shift_id AND d.settled_at IS NOT NULL)))) THEN
        RAISE EXCEPTION 'Refund must reference an unreversed recorded payment';
      END IF;
      SELECT to_tender INTO effective FROM tender_corrections WHERE payment_id=p.id
        AND order_revision<NEW.order_revision ORDER BY order_revision DESC LIMIT 1;
      effective:=COALESCE(effective,CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END);
      SELECT p.amount_cents-COALESCE(sum(amount_cents),0) INTO remaining FROM tender_refunds
        WHERE payment_id=p.id AND order_revision<=NEW.order_revision;
      IF NEW.tender IS DISTINCT FROM effective OR remaining<0 OR (from_driver AND effective<>'CASH')
        OR EXISTS(SELECT 1 FROM tender_refunds WHERE order_id=NEW.order_id AND order_revision>NEW.order_revision)
        OR EXISTS(SELECT 1 FROM tender_corrections WHERE payment_id=p.id AND order_revision>NEW.order_revision) THEN
        RAISE EXCEPTION 'Refund exceeds the payment or breaks its tender chain';
      END IF;
      SELECT snapshot INTO prior FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision-1;
      SELECT snapshot INTO current_snapshot FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision;
      SELECT COALESCE(sum(amount_cents),0) INTO captured FROM payments WHERE order_id=NEW.order_id;
      SELECT COALESCE(sum(amount_cents),0) INTO refunded FROM tender_refunds
        WHERE order_id=NEW.order_id AND order_revision<=NEW.order_revision;
      status:=CASE WHEN refunded=captured THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END;
      IF current_order.revision IS DISTINCT FROM NEW.order_revision
        OR current_order.fulfillment_status IS DISTINCT FROM 'COMPLETED'
        OR current_order.payment_status IS DISTINCT FROM status
        OR (prior->>'id') IS DISTINCT FROM NEW.order_id::text
        OR (prior->>'locationId') IS DISTINCT FROM NEW.location_id::text
        OR (prior->>'revision')::int IS DISTINCT FROM NEW.order_revision-1
        OR (current_snapshot->>'revision')::int IS DISTINCT FROM NEW.order_revision
        OR prior IS NULL OR current_snapshot IS NULL OR prior->>'fulfillmentStatus' IS DISTINCT FROM 'COMPLETED'
        OR NOT COALESCE(prior->>'paymentStatus' IN ('PAID','PARTIALLY_REFUNDED'),false) OR refunded>captured
        OR current_snapshot->>'paymentStatus' IS DISTINCT FROM status
        OR (current_snapshot-ARRAY['revision','updatedAt','paymentStatus']) IS DISTINCT FROM
           (prior-ARRAY['revision','updatedAt','paymentStatus']) THEN
        RAISE EXCEPTION 'A refund preserves the completed sale and derives payment status';
      END IF;
      IF c.type IS DISTINCT FROM 'REFUND_TENDER' OR c.location_id IS DISTINCT FROM NEW.location_id
        OR c.shift_id IS DISTINCT FROM (CASE WHEN from_driver THEN p.shift_id END)
        OR c.recorded_at IS DISTINCT FROM NEW.recorded_at OR NEW.created_txid IS DISTINCT FROM txid_current()
        OR c.created_txid IS DISTINCT FROM txid_current()
        OR c.request->>'type' IS DISTINCT FROM 'REFUND_TENDER' OR c.request->>'paymentId' IS DISTINCT FROM p.id::text
        OR c.request->>'orderId' IS DISTINCT FROM NEW.order_id::text OR (c.request->>'expectedRevision')::int IS DISTINCT FROM NEW.order_revision-1
        OR (c.request->>'amountCents')::numeric IS DISTINCT FROM NEW.amount_cents
        OR length(trim(COALESCE(c.request->>'reason','')))=0
        OR c.result IS DISTINCT FROM jsonb_build_object('refundId',NEW.id,'paymentId',p.id,'orderId',NEW.order_id,
          'orderRevision',NEW.order_revision,'tender',NEW.tender,'amountCents',NEW.amount_cents,'remainingCents',remaining) THEN
        RAISE EXCEPTION 'A refund needs its matching money command';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.location_id=NEW.location_id
        AND j.source_type='TENDER_REFUNDED' AND j.source_id=NEW.id AND j.created_txid=txid_current()
        AND j.actor_id=c.actor_id AND j.device_id=c.device_id AND j.recorded_at=NEW.recorded_at
        AND j.reason=c.request->>'reason')
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id) IS DISTINCT FROM 2
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND g.delta_cents=-NEW.amount_cents
            AND ((from_driver AND a.kind='DRIVER_CASH' AND a.shift_id=p.shift_id)
              OR (NOT from_driver AND a.kind=CASE WHEN NEW.tender='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END)))
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind='ORDER_CLEARING' AND g.delta_cents=NEW.amount_cents) THEN
        RAISE EXCEPTION 'A refund must return equal cents from the effective tender';
      END IF;
      IF (SELECT count(*) FROM order_events WHERE order_id=NEW.order_id AND revision=NEW.order_revision) IS DISTINCT FROM 1
        OR NOT EXISTS(SELECT 1 FROM order_revisions r WHERE r.order_id=NEW.order_id AND r.revision=NEW.order_revision
          AND r.device_id=c.device_id AND r.employee_id=c.actor_id::text AND r.created_at=NEW.recorded_at)
        OR NOT EXISTS(SELECT 1 FROM order_events e WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
          AND e.location_id=NEW.location_id AND e.device_id=c.device_id AND e.employee_id=c.actor_id::text
          AND e.recorded_at=NEW.recorded_at AND e.occurred_at=NEW.recorded_at AND e.type='OrderTenderRefunded'
          AND e.payload=jsonb_build_object('type','OrderTenderRefunded','refundId',NEW.id,'paymentId',p.id,
            'amountCents',NEW.amount_cents,'refundedCents',refunded,'capturedCents',captured))
        OR NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.location_id=NEW.location_id AND l.action='TENDER_REFUNDED'
          AND l.target_type='payment' AND l.target_id=p.id::text AND l.actor_employee_id=c.actor_id
          AND l.device_id::text=c.device_id AND l.reason=c.request->>'reason' AND l.details=c.result) THEN
        RAISE EXCEPTION 'A refund needs its matching event and audit record';
      END IF;
      -- Q-89: a refund off the driver has its one cash entry; a register refund has none.
      IF from_driver IS DISTINCT FROM EXISTS(SELECT 1 FROM driver_cash_movements m WHERE m.command_id=c.id)
        OR (from_driver AND NOT EXISTS(SELECT 1 FROM driver_cash_movements m WHERE m.command_id=c.id
          AND m.location_id=NEW.location_id AND m.shift_id=p.shift_id AND m.journal_id=NEW.journal_id
          AND m.recorded_at=NEW.recorded_at
          AND m.payload=jsonb_build_object('type','CASH_RETURNED','paymentId',p.id,'orderId',NEW.order_id,'amountCents',NEW.amount_cents))) THEN
        RAISE EXCEPTION 'A refund off the driver needs its matching cash entry';
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The checks, the trigger's WHEN and the three functions as 2026111001, 2026111002,
  // 2026111006, 2026112302, 2026112202 and 2026112303 wrote them: no new payment by customer
  // credit, and none taken back. Rows recorded meanwhile stay (append-only; NOT VALID on the
  // checks), and so does the credit ledger (2026112401 never rolls back by itself). A payment
  // by credit still standing on an order can then no longer be undone: put those back first.
  await sql`
    DROP TRIGGER recorded_tender_consistency ON payments;
    CREATE CONSTRAINT TRIGGER recorded_tender_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN(NEW.reverses_payment_id IS NULL AND ((NEW.tender_type='CASH' AND NEW.shift_id IS NULL) OR NEW.tender_type='CARD_EXTERNAL'))
      EXECUTE FUNCTION validate_recorded_tender();
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN
      ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID',
       'CASH_VARIANCE','REVERSAL','CARD_REFUNDED','COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED','TENDER_REVERSED','TENDER_CORRECTED','TENDER_REFUNDED')) NOT VALID;
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_owner_check;
    ALTER TABLE money_accounts DROP CONSTRAINT money_accounts_kind_check;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_kind_check CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE',
      'ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD')) NOT VALID;
    ALTER TABLE money_accounts ADD CONSTRAINT money_accounts_owner_check CHECK((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL)
      OR (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL)
      OR (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY','TIPS_HELD','REGISTER_CASH','EXTERNAL_CARD')
        AND drawer_id IS NULL AND shift_id IS NULL)) NOT VALID;
    ALTER TABLE payments DROP CONSTRAINT payments_amount_cents_check;
    ALTER TABLE payments ADD CONSTRAINT payments_amount_cents_check CHECK(
      (reverses_payment_id IS NULL AND amount_cents BETWEEN 1 AND 9007199254740991) OR
      (reverses_payment_id IS NOT NULL AND amount_cents BETWEEN -9007199254740991 AND -1
        AND shift_id IS NULL AND tender_type IN ('CASH','CARD_EXTERNAL') AND tip_cents=0)) NOT VALID;
    ALTER TABLE payments DROP CONSTRAINT payments_tender_shape;
    ALTER TABLE payments ADD CONSTRAINT payments_tender_shape CHECK(
      (tender_type='CASH' AND tendered_cents IS NOT NULL AND change_cents IS NOT NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL) OR
      (tender_type='CARD_PRESENT' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND provider_account_id IS NOT NULL AND length(provider_account_id) BETWEEN 1 AND 128
        AND provider_ref IS NOT NULL AND length(provider_ref) BETWEEN 1 AND 128 AND amount_cents+tip_cents<=9007199254740991) OR
      (tender_type='CARD_EXTERNAL' AND shift_id IS NULL AND tendered_cents IS NULL AND change_cents IS NULL
        AND tip_cents=0 AND provider_account_id IS NULL AND provider_ref IS NULL)) NOT VALID;
    CREATE OR REPLACE FUNCTION validate_recorded_tender() RETURNS trigger LANGUAGE plpgsql AS $$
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
      IF total IS NULL OR captured IS NULL OR NEW.amount_cents<=0 OR captured>total THEN
        RAISE EXCEPTION 'Recorded payments cannot pass the order total'; END IF;
      IF c.request ? 'dueCents' THEN
        -- A part of a split: its command names the balance that was due before it.
        IF jsonb_typeof(c.request->'dueCents') IS DISTINCT FROM 'number'
          OR (c.request->>'dueCents')::numeric IS DISTINCT FROM total-(captured-NEW.amount_cents) THEN
          RAISE EXCEPTION 'A part payment must name the balance due before it'; END IF;
        -- A card payment the hub's own reader is running holds part of the balance. The
        -- whole-balance rule made the reservation check refuse a payment beside it; a part
        -- would slip under that check, so it is refused here.
        IF EXISTS(SELECT 1 FROM payment_attempts a WHERE a.order_id=NEW.order_id AND a.state='RESERVED') THEN
          RAISE EXCEPTION 'A part payment cannot be recorded beside a card payment in progress'; END IF;
      ELSIF captured IS DISTINCT FROM total THEN
        -- Not said to be a part: the order is paid in full by this payment.
        RAISE EXCEPTION 'A recorded payment must pay the whole balance due';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
        WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
        AND e.type=event AND (e.payload->>'paymentId')::uuid=NEW.id
        AND (e.payload->>'amountCents')::numeric=NEW.amount_cents
        AND (e.payload->>'capturedCents')::numeric=captured
        AND (e.payload->>'totalCents')::numeric=total
        AND (r.snapshot->'quote'->>'totalCents')::numeric=total
        AND r.snapshot->>'paymentStatus'=CASE WHEN captured=total THEN 'PAID' ELSE 'PARTIALLY_PAID' END
        AND r.snapshot->>'fulfillmentStatus' NOT IN ('DRAFT','CANCELLED','COMPLETED')
        -- Q-88: delivery cash is the driver's once the order is on a run that is out. Until the
        -- driver has left (planned or not) the counter may take it.
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY'
          OR NOT EXISTS(SELECT 1 FROM delivery_run_stops s WHERE s.location_id=NEW.location_id
                    AND s.order_id=NEW.order_id AND s.active))) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
    CREATE OR REPLACE FUNCTION validate_tender_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; p payments%ROWTYPE; total numeric; captured numeric; account text;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      SELECT * INTO p FROM payments WHERE id=NEW.reverses_payment_id;
      -- Only a whole payment that staff recorded at the counter, on the same order, as the same kind.
      IF p.id IS NULL OR p.reverses_payment_id IS NOT NULL
        -- Q-81: driver cash only as money given back from the drawer, after the driver was
        -- cashed out, on a cancelled order.
        OR (p.shift_id IS NOT NULL AND NOT (p.tender_type='CASH'
          AND c.request->>'reason' IS NOT DISTINCT FROM 'MONEY_RETURNED'
          AND EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL)
          AND EXISTS(SELECT 1 FROM order_revisions r WHERE r.order_id=NEW.order_id
            AND r.revision=NEW.order_revision AND r.snapshot->>'fulfillmentStatus'='CANCELLED')))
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
    CREATE OR REPLACE FUNCTION validate_tender_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE current_order orders%ROWTYPE; p payments%ROWTYPE; c money_commands%ROWTYPE; prior jsonb; current_snapshot jsonb;
      effective text; refunded numeric; captured numeric; remaining numeric; status text; from_driver boolean;
    BEGIN
      SELECT * INTO current_order FROM orders WHERE id=NEW.order_id AND location_id=NEW.location_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Refund order is outside its location'; END IF;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      -- Q-89: the payment's driver is not cashed out, so its cash is still in the driver's hand
      -- and the refund comes off what the driver hands in.
      from_driver := p.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL);
      IF p.location_id IS DISTINCT FROM NEW.location_id OR p.order_id IS DISTINCT FROM NEW.order_id
        -- Q-81: driver cash from the drawer once its driver was cashed out. Q-89: before that,
        -- off what the driver hands in, and only cash.
        OR (from_driver AND p.tender_type<>'CASH')
        OR p.reverses_payment_id IS NOT NULL OR p.amount_cents<=0 OR p.tip_cents IS DISTINCT FROM 0
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL') OR p.order_revision>=NEW.order_revision
        OR EXISTS(SELECT 1 FROM payments WHERE reverses_payment_id=p.id)
        OR EXISTS(SELECT 1 FROM card_refunds WHERE payment_id=p.id)
        OR EXISTS(SELECT 1 FROM payments x WHERE x.order_id=NEW.order_id AND
          (x.tender_type NOT IN ('CASH','CARD_EXTERNAL')
            -- A register refund still waits for every driver on the order to be cashed out.
            OR (NOT from_driver AND x.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=x.shift_id AND d.settled_at IS NOT NULL)))) THEN
        RAISE EXCEPTION 'Refund must reference an unreversed recorded payment';
      END IF;
      SELECT to_tender INTO effective FROM tender_corrections WHERE payment_id=p.id
        AND order_revision<NEW.order_revision ORDER BY order_revision DESC LIMIT 1;
      effective:=COALESCE(effective,CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END);
      SELECT p.amount_cents-COALESCE(sum(amount_cents),0) INTO remaining FROM tender_refunds
        WHERE payment_id=p.id AND order_revision<=NEW.order_revision;
      IF NEW.tender IS DISTINCT FROM effective OR remaining<0 OR (from_driver AND effective<>'CASH')
        OR EXISTS(SELECT 1 FROM tender_refunds WHERE order_id=NEW.order_id AND order_revision>NEW.order_revision)
        OR EXISTS(SELECT 1 FROM tender_corrections WHERE payment_id=p.id AND order_revision>NEW.order_revision) THEN
        RAISE EXCEPTION 'Refund exceeds the payment or breaks its tender chain';
      END IF;
      SELECT snapshot INTO prior FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision-1;
      SELECT snapshot INTO current_snapshot FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision;
      SELECT COALESCE(sum(amount_cents),0) INTO captured FROM payments WHERE order_id=NEW.order_id;
      SELECT COALESCE(sum(amount_cents),0) INTO refunded FROM tender_refunds
        WHERE order_id=NEW.order_id AND order_revision<=NEW.order_revision;
      status:=CASE WHEN refunded=captured THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END;
      IF current_order.revision IS DISTINCT FROM NEW.order_revision
        OR current_order.fulfillment_status IS DISTINCT FROM 'COMPLETED'
        OR current_order.payment_status IS DISTINCT FROM status
        OR (prior->>'id') IS DISTINCT FROM NEW.order_id::text
        OR (prior->>'locationId') IS DISTINCT FROM NEW.location_id::text
        OR (prior->>'revision')::int IS DISTINCT FROM NEW.order_revision-1
        OR (current_snapshot->>'revision')::int IS DISTINCT FROM NEW.order_revision
        OR prior IS NULL OR current_snapshot IS NULL OR prior->>'fulfillmentStatus' IS DISTINCT FROM 'COMPLETED'
        OR NOT COALESCE(prior->>'paymentStatus' IN ('PAID','PARTIALLY_REFUNDED'),false) OR refunded>captured
        OR current_snapshot->>'paymentStatus' IS DISTINCT FROM status
        OR (current_snapshot-ARRAY['revision','updatedAt','paymentStatus']) IS DISTINCT FROM
           (prior-ARRAY['revision','updatedAt','paymentStatus']) THEN
        RAISE EXCEPTION 'A refund preserves the completed sale and derives payment status';
      END IF;
      IF c.type IS DISTINCT FROM 'REFUND_TENDER' OR c.location_id IS DISTINCT FROM NEW.location_id
        OR c.shift_id IS DISTINCT FROM (CASE WHEN from_driver THEN p.shift_id END)
        OR c.recorded_at IS DISTINCT FROM NEW.recorded_at OR NEW.created_txid IS DISTINCT FROM txid_current()
        OR c.created_txid IS DISTINCT FROM txid_current()
        OR c.request->>'type' IS DISTINCT FROM 'REFUND_TENDER' OR c.request->>'paymentId' IS DISTINCT FROM p.id::text
        OR c.request->>'orderId' IS DISTINCT FROM NEW.order_id::text OR (c.request->>'expectedRevision')::int IS DISTINCT FROM NEW.order_revision-1
        OR (c.request->>'amountCents')::numeric IS DISTINCT FROM NEW.amount_cents
        OR length(trim(COALESCE(c.request->>'reason','')))=0
        OR c.result IS DISTINCT FROM jsonb_build_object('refundId',NEW.id,'paymentId',p.id,'orderId',NEW.order_id,
          'orderRevision',NEW.order_revision,'tender',NEW.tender,'amountCents',NEW.amount_cents,'remainingCents',remaining) THEN
        RAISE EXCEPTION 'A refund needs its matching money command';
      END IF;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.location_id=NEW.location_id
        AND j.source_type='TENDER_REFUNDED' AND j.source_id=NEW.id AND j.created_txid=txid_current()
        AND j.actor_id=c.actor_id AND j.device_id=c.device_id AND j.recorded_at=NEW.recorded_at
        AND j.reason=c.request->>'reason')
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id) IS DISTINCT FROM 2
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND g.delta_cents=-NEW.amount_cents
            AND ((from_driver AND a.kind='DRIVER_CASH' AND a.shift_id=p.shift_id)
              OR (NOT from_driver AND a.kind=CASE WHEN NEW.tender='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END)))
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind='ORDER_CLEARING' AND g.delta_cents=NEW.amount_cents) THEN
        RAISE EXCEPTION 'A refund must return equal cents from the effective tender';
      END IF;
      IF (SELECT count(*) FROM order_events WHERE order_id=NEW.order_id AND revision=NEW.order_revision) IS DISTINCT FROM 1
        OR NOT EXISTS(SELECT 1 FROM order_revisions r WHERE r.order_id=NEW.order_id AND r.revision=NEW.order_revision
          AND r.device_id=c.device_id AND r.employee_id=c.actor_id::text AND r.created_at=NEW.recorded_at)
        OR NOT EXISTS(SELECT 1 FROM order_events e WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
          AND e.location_id=NEW.location_id AND e.device_id=c.device_id AND e.employee_id=c.actor_id::text
          AND e.recorded_at=NEW.recorded_at AND e.occurred_at=NEW.recorded_at AND e.type='OrderTenderRefunded'
          AND e.payload=jsonb_build_object('type','OrderTenderRefunded','refundId',NEW.id,'paymentId',p.id,
            'amountCents',NEW.amount_cents,'refundedCents',refunded,'capturedCents',captured))
        OR NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.location_id=NEW.location_id AND l.action='TENDER_REFUNDED'
          AND l.target_type='payment' AND l.target_id=p.id::text AND l.actor_employee_id=c.actor_id
          AND l.device_id::text=c.device_id AND l.reason=c.request->>'reason' AND l.details=c.result) THEN
        RAISE EXCEPTION 'A refund needs its matching event and audit record';
      END IF;
      -- Q-89: a refund off the driver has its one cash entry; a register refund has none.
      IF from_driver IS DISTINCT FROM EXISTS(SELECT 1 FROM driver_cash_movements m WHERE m.command_id=c.id)
        OR (from_driver AND NOT EXISTS(SELECT 1 FROM driver_cash_movements m WHERE m.command_id=c.id
          AND m.location_id=NEW.location_id AND m.shift_id=p.shift_id AND m.journal_id=NEW.journal_id
          AND m.recorded_at=NEW.recorded_at
          AND m.payload=jsonb_build_object('type','CASH_RETURNED','paymentId',p.id,'orderId',NEW.order_id,'amountCents',NEW.amount_cents))) THEN
        RAISE EXCEPTION 'A refund off the driver needs its matching cash entry';
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}
