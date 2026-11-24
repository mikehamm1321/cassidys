import { sql, type Kysely } from 'kysely';

/**
 * Owner, 2026-11-23 (Q-89: "a manager may give money back while the driver still holds the
 * cash, off what the driver owes"). Until now a refund of cash a driver collected waited for
 * that driver's cash-out (Q-81), because the money was given back from the drawer.
 *
 * A refund of such a payment while its driver is not cashed out now comes out of the
 * driver's hand: its journal takes the amount from DRIVER_CASH of that shift instead of
 * REGISTER_CASH, its money command carries the shift, and one new driver cash entry,
 * CASH_RETURNED, is written with it. That entry lowers what the driver hands in, so the
 * settlement expects that much less. Once the driver is cashed out a refund is a register
 * refund, exactly as before (2026112202).
 *
 * What changes, each in the latest definition of its function or check:
 * - `cash_payload_shape`: a CASH_RETURNED entry has a journal and no drawer, and names its
 *   payment and order in the entry itself (the `payment_id` column stays empty: it marks the
 *   one entry a payment brings in, `driver_tip_source_once`).
 * - `cash_movement_consistency`: skips CASH_RETURNED, which has its own check,
 *   `validate_cash_return`: the entry exists only with the refund it belongs to, written in
 *   the same transaction, for cash that driver collected.
 * - `validate_tender_refund` (2026112202): the driver's cash-out no longer refuses the refund
 *   of that driver's own cash payment; such a refund must post to that shift's DRIVER_CASH,
 *   carry the shift on its command and have its CASH_RETURNED entry, and a register refund
 *   must have none. A register refund still waits for every driver on the order.
 * - `validate_driver_settlement` (2026110814): the variance counts cash returned, and the
 *   summary's `cashReturnedCents` (absent means 0) must equal it.
 */
// rollback-safe: no table or column changes; two trigger functions and one check allow more, and one check and one trigger function are added. DATA written by this release is NOT fully readable by the previous release where a refund off a driver was used: (1) a shift that holds a CASH_RETURNED entry cannot be read there (the old entry schema refuses the type), so that driver's cash page, the counter's cash panel, a settlement and a card tip payout for that shift fail and the shift cannot be closed; (2) the old daily close counts that refund against counter cash instead of driver cash, and a day closed on the old release saves that split. Before rolling back past this migration: cash out every driver, and do not close a day that holds such a refund on the old release (docs/runbooks/hub-install.md). Nothing else is affected. down() puts the old rules back for new rows (NOT VALID on the check, so the recorded entries stay).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND payment_id IS NULL
        AND (journal_id IS NOT NULL) = (payload->>'type'='CASH_HANDED_IN' OR (payload->>'amountCents')::numeric<>0)
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      -- Q-89: the payment is named in the entry itself; the payment_id column stays the mark
      -- of the one entry a payment brings in (driver_tip_source_once).
      (payload->>'type'='CASH_RETURNED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'paymentId')::uuid IS NOT NULL AND (payload->>'orderId')::uuid IS NOT NULL
        AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb) OR
      (payload->>'type'='CARD_TIP_PAID' AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'drawerId'-'allocations'='{}'::jsonb),false));
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type' NOT IN ('CASH_CAPTURED','VARIANCE_ACCEPTED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_RETURNED')) EXECUTE FUNCTION validate_cash_movement();
    CREATE FUNCTION validate_cash_return() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- Written only with the refund it belongs to, for cash this driver collected.
      IF NOT EXISTS(SELECT 1 FROM tender_refunds r JOIN payments p ON p.id=r.payment_id
        WHERE r.command_id=NEW.command_id AND r.journal_id=NEW.journal_id AND r.payment_id::text=NEW.payload->>'paymentId'
          AND r.location_id=NEW.location_id AND r.created_txid=txid_current() AND r.recorded_at=NEW.recorded_at
          AND p.shift_id=NEW.shift_id AND p.tender_type='CASH' AND r.tender='CASH'
          AND r.order_id::text=NEW.payload->>'orderId' AND r.amount_cents=(NEW.payload->>'amountCents')::numeric) THEN
        RAISE EXCEPTION 'Cash returned by a driver belongs to its refund';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER cash_return_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type'='CASH_RETURNED') EXECUTE FUNCTION validate_cash_return();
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
    CREATE OR REPLACE FUNCTION validate_driver_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; bank numeric; captured numeric; handed numeric; declared numeric; variance numeric; driver uuid; earned numeric; paid numeric; returned numeric;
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
      -- Q-89: money given back to customers out of the driver's hand is not owed to the shop.
      SELECT COALESCE(sum((payload->>'amountCents')::numeric),0) INTO returned FROM driver_cash_movements WHERE shift_id=NEW.shift_id AND payload->>'type'='CASH_RETURNED';
      variance := handed-bank-captured+returned;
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
        OR COALESCE((NEW.summary->>'cashReturnedCents')::numeric,0) IS DISTINCT FROM returned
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

export async function down(db: Kysely<unknown>): Promise<void> {
  // The checks and functions as 2026112203, 2026110814 and 2026112202 wrote them. Entries and
  // refunds recorded meanwhile stay (append-only); the old rules apply to new rows.
  await sql`
    DROP TRIGGER cash_return_consistency ON driver_cash_movements;
    DROP FUNCTION validate_cash_return();
    DROP TRIGGER cash_movement_consistency ON driver_cash_movements;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.payload->>'type' NOT IN ('CASH_CAPTURED','VARIANCE_ACCEPTED','CARD_TIP_EARNED','CARD_TIP_PAID')) EXECUTE FUNCTION validate_cash_movement();
    ALTER TABLE driver_cash_movements DROP CONSTRAINT cash_payload_shape;
    ALTER TABLE driver_cash_movements ADD CONSTRAINT cash_payload_shape CHECK(COALESCE(
      (payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL AND payment_id IS NULL AND payload-'type'-'amountCents'='{}'::jsonb) OR
      (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND payment_id IS NULL
        AND (journal_id IS NOT NULL) = (payload->>'type'='CASH_HANDED_IN' OR (payload->>'amountCents')::numeric<>0)
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'amountCents'-'drawerId'='{}'::jsonb) OR
      (payload->>'type' IN ('CASH_CAPTURED','CARD_TIP_EARNED') AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NOT NULL
        AND (payload->>'paymentId')::uuid=payment_id AND (payload->>'orderId')::uuid IS NOT NULL AND payload-'type'-'amountCents'-'paymentId'-'orderId'='{}'::jsonb) OR
      (payload->>'type'='VARIANCE_ACCEPTED' AND drawer_id IS NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND length(btrim(payload->>'reason')) BETWEEN 1 AND 200 AND payload-'type'-'deltaCents'-'reason'='{}'::jsonb) OR
      (payload->>'type'='CARD_TIP_PAID' AND drawer_id IS NOT NULL AND journal_id IS NOT NULL AND payment_id IS NULL
        AND (payload->>'drawerId')::uuid=drawer_id AND payload-'type'-'drawerId'-'allocations'='{}'::jsonb),false)) NOT VALID;
    CREATE OR REPLACE FUNCTION validate_tender_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE current_order orders%ROWTYPE; p payments%ROWTYPE; c money_commands%ROWTYPE; prior jsonb; current_snapshot jsonb;
      effective text; refunded numeric; captured numeric; remaining numeric; status text;
    BEGIN
      SELECT * INTO current_order FROM orders WHERE id=NEW.order_id AND location_id=NEW.location_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Refund order is outside its location'; END IF;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF p.location_id IS DISTINCT FROM NEW.location_id OR p.order_id IS DISTINCT FROM NEW.order_id
        -- Q-81: driver cash once its driver was cashed out (it is then in the drawer).
        OR (p.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=p.shift_id AND d.settled_at IS NOT NULL))
        OR p.reverses_payment_id IS NOT NULL OR p.amount_cents<=0 OR p.tip_cents IS DISTINCT FROM 0
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL') OR p.order_revision>=NEW.order_revision
        OR EXISTS(SELECT 1 FROM payments WHERE reverses_payment_id=p.id)
        OR EXISTS(SELECT 1 FROM card_refunds WHERE payment_id=p.id)
        OR EXISTS(SELECT 1 FROM payments x WHERE x.order_id=NEW.order_id AND
          (x.tender_type NOT IN ('CASH','CARD_EXTERNAL')
            OR (x.shift_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM driver_cash_states d WHERE d.shift_id=x.shift_id AND d.settled_at IS NOT NULL)))) THEN
        RAISE EXCEPTION 'Refund must reference an unreversed recorded payment';
      END IF;
      SELECT to_tender INTO effective FROM tender_corrections WHERE payment_id=p.id
        AND order_revision<NEW.order_revision ORDER BY order_revision DESC LIMIT 1;
      effective:=COALESCE(effective,CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END);
      SELECT p.amount_cents-COALESCE(sum(amount_cents),0) INTO remaining FROM tender_refunds
        WHERE payment_id=p.id AND order_revision<=NEW.order_revision;
      IF NEW.tender IS DISTINCT FROM effective OR remaining<0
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
      IF c.type IS DISTINCT FROM 'REFUND_TENDER' OR c.location_id IS DISTINCT FROM NEW.location_id OR c.shift_id IS NOT NULL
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
          WHERE g.transaction_id=NEW.journal_id AND a.kind=CASE WHEN NEW.tender='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END
            AND g.delta_cents=-NEW.amount_cents)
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
      RETURN NEW;
    END $$;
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
