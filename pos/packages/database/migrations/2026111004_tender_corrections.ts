import { sql, type Kysely } from 'kysely';

// rollback-safe: additive table and values. down disables new corrections but preserves
// all facts. Once correction events exist, older app versions cannot read them: fix forward.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN
      ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID',
       'CASH_VARIANCE','REVERSAL','CARD_REFUNDED','COUNTER_CASH_RECORDED','EXTERNAL_CARD_RECORDED','TENDER_REVERSED','TENDER_CORRECTED'));
    ALTER TABLE money_commands DROP CONSTRAINT money_commands_type_check;
    ALTER TABLE money_commands ADD CONSTRAINT money_commands_type_check CHECK(type IN
      ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS','CAPTURE_CASH','PAY_CARD_TIPS','SETTLE','RECORD_CARD_CAPTURE',
       'ALLOCATE_CARD_TIP','RECORD_TENDER','REVERSE_TENDER','CORRECT_TENDER'));
    CREATE TABLE IF NOT EXISTS tender_corrections (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      order_id uuid NOT NULL REFERENCES orders(id), payment_id uuid NOT NULL,
      command_id uuid NOT NULL UNIQUE, journal_id uuid NOT NULL UNIQUE,
      order_revision integer NOT NULL CHECK(order_revision>1),
      from_tender text NOT NULL CHECK(from_tender IN ('CASH','CREDIT')),
      to_tender text NOT NULL CHECK(to_tender IN ('CASH','CREDIT') AND to_tender<>from_tender),
      amount_cents bigint NOT NULL CHECK(amount_cents BETWEEN 1 AND 9007199254740991),
      recorded_at timestamptz NOT NULL, created_txid bigint NOT NULL DEFAULT txid_current(),
      UNIQUE(payment_id,order_revision), UNIQUE(location_id,id),
      FOREIGN KEY(location_id,payment_id) REFERENCES payments(location_id,id),
      FOREIGN KEY(location_id,command_id) REFERENCES money_commands(location_id,id) DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id)
    );
    DROP TRIGGER IF EXISTS tender_corrections_disabled ON tender_corrections;
    DROP TRIGGER IF EXISTS tender_corrections_append_only ON tender_corrections;
    CREATE TRIGGER tender_corrections_append_only BEFORE UPDATE OR DELETE ON tender_corrections
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE OR REPLACE FUNCTION validate_tender_correction() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE p payments%ROWTYPE; c money_commands%ROWTYPE; current_order orders%ROWTYPE; prior jsonb; current_snapshot jsonb; effective text;
      before_account text; after_account text;
    BEGIN
      SELECT * INTO current_order FROM orders WHERE id=NEW.order_id AND location_id=NEW.location_id FOR UPDATE;
      SELECT * INTO STRICT p FROM payments WHERE id=NEW.payment_id;
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF p.location_id<>NEW.location_id OR p.order_id<>NEW.order_id OR p.shift_id IS NOT NULL
        OR p.reverses_payment_id IS NOT NULL OR p.amount_cents<>NEW.amount_cents OR p.tip_cents<>0
        OR p.tender_type NOT IN ('CASH','CARD_EXTERNAL')
        OR EXISTS(SELECT 1 FROM payments WHERE reverses_payment_id=p.id)
        OR EXISTS(SELECT 1 FROM card_refunds WHERE payment_id=p.id) THEN
        RAISE EXCEPTION 'A correction reclassifies one whole counter payment only';
      END IF;
      SELECT to_tender INTO effective FROM tender_corrections WHERE payment_id=p.id
        AND order_revision<NEW.order_revision ORDER BY order_revision DESC LIMIT 1;
      effective:=COALESCE(effective,CASE WHEN p.tender_type='CASH' THEN 'CASH' ELSE 'CREDIT' END);
      IF NEW.from_tender<>effective OR p.order_revision>=NEW.order_revision
        OR EXISTS(SELECT 1 FROM tender_corrections WHERE payment_id=p.id AND order_revision>NEW.order_revision) THEN
        RAISE EXCEPTION 'A correction must follow the effective tender chain';
      END IF;
      SELECT snapshot INTO prior FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision-1;
      SELECT snapshot INTO current_snapshot FROM order_revisions WHERE order_id=NEW.order_id AND revision=NEW.order_revision;
      IF current_order.id IS NULL OR current_order.revision IS DISTINCT FROM NEW.order_revision
        OR current_order.fulfillment_status IS DISTINCT FROM 'COMPLETED' OR current_order.payment_status IS DISTINCT FROM 'PAID'
        OR NOT COALESCE(current_order.fulfillment_type IN ('PICKUP','DINE_IN','CATERING'),false)
        OR prior IS NULL OR current_snapshot IS NULL OR prior->>'fulfillmentStatus' IS DISTINCT FROM 'COMPLETED'
        OR prior->>'paymentStatus' IS DISTINCT FROM 'PAID'
        OR prior->'fulfillment'->>'type' IS DISTINCT FROM current_order.fulfillment_type
        OR prior->>'id' IS DISTINCT FROM NEW.order_id::text OR prior->>'locationId' IS DISTINCT FROM NEW.location_id::text
        OR (prior->>'revision')::integer IS DISTINCT FROM NEW.order_revision-1
        OR current_snapshot->>'id' IS DISTINCT FROM NEW.order_id::text OR current_snapshot->>'locationId' IS DISTINCT FROM NEW.location_id::text
        OR (current_snapshot->>'revision')::integer IS DISTINCT FROM NEW.order_revision
        OR prior->'quote'->>'ok' IS DISTINCT FROM 'true'
        OR (prior->'quote'->>'totalCents')::numeric IS DISTINCT FROM current_order.total_cents
        OR (prior-ARRAY['revision','updatedAt']) IS DISTINCT FROM (current_snapshot-ARRAY['revision','updatedAt']) THEN
        RAISE EXCEPTION 'A correction leaves a completed paid counter order unchanged';
      END IF;
      IF NEW.created_txid<>txid_current() OR c.created_txid<>txid_current() OR c.type<>'CORRECT_TENDER'
        OR c.location_id<>NEW.location_id OR c.shift_id IS NOT NULL OR c.recorded_at<>NEW.recorded_at
        OR c.request->>'type' IS DISTINCT FROM 'CORRECT_TENDER'
        OR c.request->>'paymentId' IS DISTINCT FROM p.id::text
        OR c.request->>'orderId' IS DISTINCT FROM NEW.order_id::text
        OR (c.request->>'expectedRevision')::integer+1 IS DISTINCT FROM NEW.order_revision
        OR c.request->>'tender' IS DISTINCT FROM NEW.to_tender
        OR NOT COALESCE(length(btrim(c.request->>'reason')) BETWEEN 1 AND 200,false)
        OR c.result->>'correctionId' IS DISTINCT FROM NEW.id::text
        OR c.result->>'paymentId' IS DISTINCT FROM p.id::text
        OR c.result->>'orderId' IS DISTINCT FROM NEW.order_id::text
        OR c.result->>'from' IS DISTINCT FROM NEW.from_tender OR c.result->>'to' IS DISTINCT FROM NEW.to_tender
        OR (c.result->>'amountCents')::numeric IS DISTINCT FROM NEW.amount_cents
        OR (c.result->>'orderRevision')::integer IS DISTINCT FROM NEW.order_revision THEN
        RAISE EXCEPTION 'A correction must match its new command and saved response';
      END IF;
      before_account:=CASE WHEN NEW.from_tender='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END;
      after_account:=CASE WHEN NEW.to_tender='CASH' THEN 'REGISTER_CASH' ELSE 'EXTERNAL_CARD' END;
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.location_id=NEW.location_id
        AND j.source_type='TENDER_CORRECTED' AND j.source_id=NEW.id AND j.created_txid=txid_current()
        AND j.actor_id=c.actor_id AND j.device_id=c.device_id AND j.recorded_at=NEW.recorded_at
        AND j.reason=c.request->>'reason')
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind=before_account AND g.delta_cents=-NEW.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings g JOIN money_accounts a ON a.id=g.account_id
          WHERE g.transaction_id=NEW.journal_id AND a.kind=after_account AND g.delta_cents=NEW.amount_cents) THEN
        RAISE EXCEPTION 'A correction must transfer equal cents between cash and credit';
      END IF;
      IF (SELECT count(*) FROM order_events WHERE order_id=NEW.order_id AND revision=NEW.order_revision)<>1
        OR NOT EXISTS(SELECT 1 FROM order_revisions r WHERE r.order_id=NEW.order_id AND r.revision=NEW.order_revision
          AND r.device_id=c.device_id AND r.employee_id=c.actor_id::text AND r.created_at=NEW.recorded_at)
        OR NOT EXISTS(SELECT 1 FROM order_events e WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision
        AND e.location_id=NEW.location_id AND e.device_id=c.device_id AND e.employee_id=c.actor_id::text
        AND e.recorded_at=NEW.recorded_at AND e.occurred_at=NEW.recorded_at
        AND e.type='OrderTenderCorrected' AND e.payload->>'paymentId'=p.id::text
        AND e.payload->>'correctionId'=NEW.id::text AND e.payload->>'from'=NEW.from_tender
        AND e.payload->>'to'=NEW.to_tender AND (e.payload->>'amountCents')::numeric=NEW.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.location_id=NEW.location_id AND l.action='TENDER_CORRECTED'
          AND l.target_type='payment' AND l.target_id=p.id::text AND l.actor_employee_id=c.actor_id
          AND l.device_id::text=c.device_id AND l.reason=c.request->>'reason' AND l.details->>'correctionId'=NEW.id::text) THEN
        RAISE EXCEPTION 'A correction needs its matching event and audit record';
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS tender_correction_consistency ON tender_corrections;
    CREATE CONSTRAINT TRIGGER tender_correction_consistency AFTER INSERT ON tender_corrections
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_tender_correction();
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  // Keep the chain and all money facts. Previous application code must not write corrections.
  await sql`CREATE OR REPLACE FUNCTION refuse_tender_correction() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Tender corrections disabled by rollback'; END $$;
    CREATE TRIGGER tender_corrections_disabled BEFORE INSERT ON tender_corrections
      FOR EACH ROW EXECUTE FUNCTION refuse_tender_correction();`.execute(db);
}
