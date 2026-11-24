import { sql, type Kysely } from 'kysely';

/**
 * Owner, 2026-11-22 (Q-81: "cash a driver collected can be undone or refunded with a manager's
 * approval, from the drawer once the driver's shift is settled"). Once a driver is cashed out
 * (`driver_cash_states.settled_at`), the cash they collected is in the register drawer, so
 * giving it back is a register payout exactly like counter cash: a reversal row (shift_id
 * NULL, REGISTER_CASH) or a recorded refund (REGISTER_CASH). The driver's settlement is not
 * touched. Before the driver is cashed out both stay refused.
 *
 * Only the driver-cash conditions change, in the functions' latest definitions:
 * - `validate_tender_reversal` (2026111002): a payment with a shift may be undone when its
 *   driver is cashed out, the undo is MONEY_RETURNED and the order is CANCELLED (an undo on
 *   any other order would leave it owing again; a finished one is refunded instead).
 * - `validate_tender_refund` (2026111006): a payment with a shift, and an order holding one,
 *   may be refunded when that driver is cashed out.
 * The reversal row itself still has shift_id NULL, so `payments_amount_cents_check` is
 * unchanged.
 */
// rollback-safe: only the bodies of two trigger functions change, and they allow more (an undo or refund of a cashed-out driver's cash, which the previous release never writes). No table, column, check or trigger changes. DATA written by this release (a reversal or refund of driver cash) is read by the previous release as an ordinary register payout; its payment sheet just offers nothing more on that payment.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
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
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The functions as 2026111002 and 2026111006 wrote them: driver cash is never undone or
  // refunded. Rows written meanwhile stay (append-only); the old rules apply to new rows.
  await sql`
    CREATE OR REPLACE FUNCTION validate_tender_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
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
    CREATE OR REPLACE FUNCTION validate_tender_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE current_order orders%ROWTYPE; p payments%ROWTYPE; c money_commands%ROWTYPE; prior jsonb; current_snapshot jsonb;
      effective text; refunded numeric; captured numeric; remaining numeric; status text;
    BEGIN
      SELECT * INTO current_order FROM orders WHERE id=NEW.order_id AND location_id=NEW.location_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Refund order is outside its location'; END IF;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF p.location_id IS DISTINCT FROM NEW.location_id OR p.order_id IS DISTINCT FROM NEW.order_id OR p.shift_id IS NOT NULL
        OR p.reverses_payment_id IS NOT NULL OR p.amount_cents<=0 OR p.tip_cents IS DISTINCT FROM 0
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL') OR p.order_revision>=NEW.order_revision
        OR EXISTS(SELECT 1 FROM payments WHERE reverses_payment_id=p.id)
        OR EXISTS(SELECT 1 FROM card_refunds WHERE payment_id=p.id)
        OR EXISTS(SELECT 1 FROM payments WHERE order_id=NEW.order_id AND
          (tender_type NOT IN ('CASH','CARD_EXTERNAL') OR shift_id IS NOT NULL)) THEN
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
  `.execute(db);
}
