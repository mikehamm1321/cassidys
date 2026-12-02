import { sql, type Kysely } from 'kysely';

/**
 * M6-T07 (Q-59): an order can be paid by several recorded payments (a split check).
 *
 * `validate_recorded_tender` used to accept a recorded payment only when it paid the whole
 * balance. It now also accepts a part, and only when the payment's own command says it is
 * one: the command names the balance that was due before it (`dueCents`), and that must be
 * exactly the order total less everything already recorded. Without `dueCents` the old rule
 * stands unchanged: the whole balance or nothing.
 *
 * In both cases the payments of an order never pass its total, and the order's event and
 * snapshot must say what the payments say: `capturedCents` is the sum after this payment,
 * PAID when that is the total, PARTIALLY_PAID before.
 */
// rollback-safe: only the body of one trigger function changes; no table, column or check changes. The DATA is another matter: once an order holds a part payment, the previous release still reads it (PARTIALLY_PAID and several payments per order already exist for undone payments and driver cash), but its payment sheet sends such an order to a manager instead of taking the rest. Fix forward.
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
        -- Delivery cash is the driver's: it is collected on the shift, never at the counter.
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY')) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The function as migration 2026111001 wrote it: the whole balance or nothing. Part
  // payments recorded meanwhile stay (append-only); the old rule comes back for new rows.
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
        AND (NEW.tender_type<>'CASH' OR r.snapshot->'fulfillment'->>'type'<>'DELIVERY')) THEN
        RAISE EXCEPTION 'A recorded payment needs its matching payment event and revision';
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}
