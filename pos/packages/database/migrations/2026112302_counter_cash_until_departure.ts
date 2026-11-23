import { sql, type Kysely } from 'kysely';

/**
 * Owner, 2026-11-23 (Q-88). With automatic assignment on, every ready delivery is on a
 * driver's plan within seconds, so the rule of 2026112201 ("no counter Cash while the order
 * is planned for a driver") refused nearly every customer who walked in to pay for a
 * delivery. The counter may now record Cash for a delivery until its driver has left: only an
 * active `delivery_run_stops` row (its run is out) refuses it. A planned order that is paid
 * stays on its plan; the driver's phone reads the order and says "Paid".
 *
 * Only that one condition of `validate_recorded_tender` changes (copied from 2026112201, its
 * latest definition). Read at commit, as before. The payment locks the order row before the
 * shop's row, as DEPART does, so a payment and a departure for the same order take turns:
 * whichever commits second sees the first.
 */
// rollback-safe: only the body of one trigger function changes, and it allows more (counter cash on a delivery that is planned and has not left, which the previous release never writes). No table, column, check or trigger changes. DATA written by this release (such a payment) is read by the previous release as an ordinary paid order on a plan, which it already handles (an order paid before it was planned).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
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
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The function as 2026112201 wrote it: no counter Cash while the delivery is planned for a
  // driver. Payments recorded meanwhile stay (append-only); the old rule comes back for new rows.
  await sql`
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
        -- Q-83: delivery cash is the driver's while the order is on a run that is out or on a
        -- driver's plan; otherwise the counter may take it ("take payment first").
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY'
          OR NOT (EXISTS(SELECT 1 FROM delivery_run_stops s WHERE s.location_id=NEW.location_id
                    AND s.order_id=NEW.order_id AND s.active)
                  OR EXISTS(SELECT 1 FROM delivery_plan_stops s WHERE s.location_id=NEW.location_id
                    AND s.order_id=NEW.order_id)))) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}
