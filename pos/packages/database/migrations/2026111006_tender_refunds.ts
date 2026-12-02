import { sql, type Kysely } from 'kysely';

// rollback-safe: retain all refund facts and only disable new writes on down.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN
      ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID',
       'CASH_VARIANCE','REVERSAL','CARD_REFUNDED','COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED','TENDER_REVERSED','TENDER_CORRECTED','TENDER_REFUNDED'));
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN
      ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS','CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE',
       'ALLOCATE_CARD_TIP','RECORD_TENDER','REVERSE_TENDER','CORRECT_TENDER','REFUND_TENDER'));
    CREATE TABLE IF NOT EXISTS tender_refunds (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      order_id uuid NOT NULL REFERENCES orders(id), payment_id uuid NOT NULL,
      command_id uuid NOT NULL UNIQUE, journal_id uuid NOT NULL UNIQUE,
      order_revision integer NOT NULL CHECK(order_revision>1),
      tender text NOT NULL CHECK(tender IN ('CASH','CREDIT')),
      amount_cents bigint NOT NULL CHECK(amount_cents BETWEEN 1 AND 9007199254740991),
      recorded_at timestamptz NOT NULL, created_txid bigint NOT NULL DEFAULT txid_current(),
      UNIQUE(order_id,order_revision), UNIQUE(location_id,id),
      FOREIGN KEY(location_id,payment_id) REFERENCES payments(location_id,id),
      FOREIGN KEY(location_id,command_id) REFERENCES money_commands(location_id,id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id)
    );
    CREATE INDEX IF NOT EXISTS tender_refunds_payment ON tender_refunds(payment_id);
    DROP TRIGGER IF EXISTS tender_refunds_disabled ON tender_refunds;
    DROP TRIGGER IF EXISTS tender_refunds_append_only ON tender_refunds;
    CREATE TRIGGER tender_refunds_append_only BEFORE UPDATE OR DELETE ON tender_refunds
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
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
    DROP TRIGGER IF EXISTS tender_refund_consistency ON tender_refunds;
    CREATE CONSTRAINT TRIGGER tender_refund_consistency AFTER INSERT ON tender_refunds
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_tender_refund();
    CREATE OR REPLACE FUNCTION validate_tender_refund_companion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME='order_events' THEN
        IF NEW.type='OrderTenderRefunded' AND NOT EXISTS(SELECT 1 FROM tender_refunds r
          WHERE r.id::text=NEW.payload->>'refundId' AND r.order_id=NEW.order_id AND r.order_revision=NEW.revision
            AND r.created_txid=txid_current())
          THEN RAISE EXCEPTION 'Refund event needs its refund record'; END IF;
      ELSE
        IF NEW.source_type='TENDER_REFUNDED' AND NOT EXISTS(SELECT 1 FROM tender_refunds r WHERE r.journal_id=NEW.id)
          THEN RAISE EXCEPTION 'Refund journal needs its refund record'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS tender_refund_event_companion ON order_events;
    CREATE CONSTRAINT TRIGGER tender_refund_event_companion AFTER INSERT ON order_events
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_tender_refund_companion();
    DROP TRIGGER IF EXISTS tender_refund_journal_companion ON journal_transactions;
    CREATE CONSTRAINT TRIGGER tender_refund_journal_companion AFTER INSERT ON journal_transactions
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_tender_refund_companion();
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE OR REPLACE FUNCTION refuse_tender_refund() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Recorded refunds disabled by rollback'; END $$;
    CREATE TRIGGER tender_refunds_disabled BEFORE INSERT ON tender_refunds
      FOR EACH ROW EXECUTE FUNCTION refuse_tender_refund();`.execute(db);
}
