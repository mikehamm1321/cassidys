import { sql, type Kysely } from 'kysely';

/**
 * M6-T09: card refunds (PAYMENTS_SPEC "Refund and void behavior"). A refund is reserved
 * against its captured payment under that payment's lock (refunds never exceed it), sent
 * to Stripe under one saved key inside a lease and a 23-hour retry window (like checkout
 * operations), and resolved only from a saved provider receipt. Money (journal, order
 * event and revision) is written once, when Stripe confirms it, and checked at commit.
 */
// rollback-safe: the journal source check only gains CARD_REFUNDED, which the previous release never writes.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL','CARD_REFUNDED'));

    CREATE TABLE card_refunds (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, order_id uuid NOT NULL, payment_id uuid NOT NULL,
      amount_cents bigint NOT NULL CHECK(amount_cents BETWEEN 1 AND 9007199254740991),
      reason text NOT NULL CHECK(reason IN ('CUSTOMER_COMPLAINT','WRONG_ORDER','ORDER_CANCELLED','CHARGED_TWICE','OTHER')),
      note text CHECK(note IS NULL OR length(btrim(note)) BETWEEN 1 AND 200),
      request_key text NOT NULL CHECK(length(request_key) BETWEEN 1 AND 128),
      request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
      command jsonb NOT NULL,
      requested_by uuid NOT NULL, approved_by uuid NOT NULL, override_id uuid,
      device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 64),
      state text NOT NULL CHECK(state IN ('REQUESTED','PENDING','SUCCEEDED','FAILED','CANCELLED')),
      failure text CHECK(failure IN ('PROVIDER_FAILED','REFUSED','NOT_CREATED')),
      provider_refund_id text CHECK(provider_refund_id ~ '^re_[A-Za-z0-9]{1,120}$'),
      journal_id uuid UNIQUE, order_revision integer CHECK(order_revision>1),
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, resolved_at timestamptz,
      UNIQUE(location_id,id), UNIQUE(location_id,request_key),
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id),
      FOREIGN KEY(location_id,payment_id) REFERENCES payments(location_id,id),
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id),
      CHECK((state='SUCCEEDED')=(journal_id IS NOT NULL) AND (state='SUCCEEDED')=(order_revision IS NOT NULL)),
      CHECK((state='FAILED')=(failure IS NOT NULL)),
      CHECK((state IN ('SUCCEEDED','FAILED','CANCELLED'))=(resolved_at IS NOT NULL)),
      CHECK(state NOT IN ('PENDING','SUCCEEDED','CANCELLED') OR provider_refund_id IS NOT NULL),
      CHECK(failure IS DISTINCT FROM 'PROVIDER_FAILED' OR provider_refund_id IS NOT NULL),
      CHECK(updated_at>=created_at),
      -- Someone else's approval is always a recorded manager override.
      CHECK(approved_by=requested_by OR override_id IS NOT NULL)
    );
    CREATE UNIQUE INDEX card_refund_provider_ref ON card_refunds(provider_refund_id) WHERE provider_refund_id IS NOT NULL;
    CREATE INDEX card_refunds_payment ON card_refunds(payment_id);
    CREATE INDEX card_refunds_order ON card_refunds(location_id,order_id);
    CREATE INDEX card_refunds_open ON card_refunds(location_id,created_at) WHERE state IN ('REQUESTED','PENDING');

    CREATE TABLE card_refund_sends (
      id uuid PRIMARY KEY, refund_id uuid NOT NULL REFERENCES card_refunds(id),
      ordinal integer NOT NULL CHECK(ordinal>0), sent_at timestamptz NOT NULL,
      lease_until timestamptz NOT NULL, retry_before timestamptz NOT NULL,
      UNIQUE(refund_id,ordinal), UNIQUE(refund_id,id),
      CHECK(lease_until>sent_at AND lease_until<=retry_before AND lease_until<=sent_at+interval '60 seconds')
    );
    CREATE TABLE card_refund_observations (
      id uuid PRIMARY KEY, refund_id uuid NOT NULL REFERENCES card_refunds(id),
      source text NOT NULL CHECK(source IN ('SEND','POLL')), send_id uuid,
      result jsonb NOT NULL, recorded_at timestamptz NOT NULL,
      FOREIGN KEY(refund_id,send_id) REFERENCES card_refund_sends(refund_id,id),
      CHECK((source='SEND')=(send_id IS NOT NULL))
    );
    CREATE UNIQUE INDEX card_refund_send_reply ON card_refund_observations(send_id) WHERE send_id IS NOT NULL;
    CREATE INDEX card_refund_observation_history ON card_refund_observations(refund_id,recorded_at);
    CREATE TABLE card_refund_blocks (
      refund_id uuid PRIMARY KEY REFERENCES card_refunds(id),
      reason text NOT NULL CHECK(reason IN ('EXPIRED','CLOCK_REGRESSION')), recorded_at timestamptz NOT NULL
    );
    CREATE TRIGGER card_refund_send_immutable BEFORE UPDATE OR DELETE ON card_refund_sends FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER card_refund_observation_immutable BEFORE UPDATE OR DELETE ON card_refund_observations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER card_refund_block_immutable BEFORE UPDATE OR DELETE ON card_refund_blocks FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

    -- A new refund: this hub's own captured card payment, the saved command built from it,
    -- and with every refund not FAILED or CANCELLED, no more than the payment captured.
    CREATE FUNCTION protect_card_refund_request() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE p payments%ROWTYPE; a payment_attempts%ROWTYPE; held numeric;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Card refunds require read committed isolation'; END IF;
      SELECT * INTO p FROM payments WHERE id=NEW.payment_id AND location_id=NEW.location_id FOR UPDATE;
      IF NOT FOUND OR p.tender_type<>'CARD_PRESENT' OR p.order_id<>NEW.order_id OR p.attempt_id IS NULL
        OR p.provider_ref IS NULL OR p.provider_name IS DISTINCT FROM 'stripe' OR p.provider_environment IS DISTINCT FROM 'TEST' THEN
        RAISE EXCEPTION 'Card refund needs a captured card payment' USING ERRCODE='CR001'; END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=p.attempt_id AND location_id=p.location_id;
      IF NEW.state<>'REQUESTED' OR NEW.failure IS NOT NULL OR NEW.provider_refund_id IS NOT NULL
        OR NEW.journal_id IS NOT NULL OR NEW.order_revision IS NOT NULL OR NEW.resolved_at IS NOT NULL
        OR NEW.updated_at<>NEW.created_at OR a.state<>'CAPTURED' OR a.payment_id IS DISTINCT FROM p.id
        OR NOT COALESCE(length(btrim(NEW.command->>'adapterVersion')) BETWEEN 1 AND 128,false)
        OR NEW.command IS DISTINCT FROM jsonb_build_object('refundId',NEW.id,'key','refund:'||NEW.id::text,
          'adapterVersion',NEW.command->>'adapterVersion','locationId',NEW.location_id,'orderId',NEW.order_id,
          'paymentId',NEW.payment_id,'paymentRef',p.provider_ref,'amountCents',NEW.amount_cents,'reason',NEW.reason,
          'intent',a.intent) THEN
        RAISE EXCEPTION 'Card refund must match its saved payment' USING ERRCODE='CR002'; END IF;
      SELECT COALESCE(sum(amount_cents),0) INTO held FROM card_refunds
        WHERE payment_id=p.id AND state IN ('REQUESTED','PENDING','SUCCEEDED');
      IF held+NEW.amount_cents>p.amount_cents THEN
        RAISE EXCEPTION 'Card refunds exceed the captured payment' USING ERRCODE='CR003'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER card_refund_request BEFORE INSERT ON card_refunds FOR EACH ROW EXECUTE FUNCTION protect_card_refund_request();

    -- Only the state moves, forward, and only on a saved receipt that says so. Kept forever.
    CREATE FUNCTION protect_card_refund_change() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE last_lease timestamptz;
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Card refunds are kept' USING ERRCODE='CR004'; END IF;
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Card refunds require read committed isolation'; END IF;
      IF NOT ((OLD.state='REQUESTED' AND NEW.state IN ('PENDING','SUCCEEDED','FAILED','CANCELLED'))
          OR (OLD.state='PENDING' AND NEW.state IN ('SUCCEEDED','FAILED','CANCELLED')))
        OR (NEW.id,NEW.location_id,NEW.order_id,NEW.payment_id,NEW.amount_cents,NEW.reason,NEW.note,NEW.request_key,
            NEW.request_hash,NEW.command,NEW.requested_by,NEW.approved_by,NEW.override_id,NEW.device_id,NEW.created_at)
          IS DISTINCT FROM (OLD.id,OLD.location_id,OLD.order_id,OLD.payment_id,OLD.amount_cents,OLD.reason,OLD.note,OLD.request_key,
            OLD.request_hash,OLD.command,OLD.requested_by,OLD.approved_by,OLD.override_id,OLD.device_id,OLD.created_at)
        OR (OLD.provider_refund_id IS NOT NULL AND NEW.provider_refund_id IS DISTINCT FROM OLD.provider_refund_id)
        OR NEW.updated_at<OLD.updated_at THEN
        RAISE EXCEPTION 'Card refund change not allowed' USING ERRCODE='CR004'; END IF;
      SELECT max(lease_until) INTO last_lease FROM card_refund_sends WHERE refund_id=NEW.id;
      IF NOT EXISTS(SELECT 1 FROM card_refund_observations o WHERE o.refund_id=NEW.id AND (
          (NEW.state IN ('PENDING','SUCCEEDED','CANCELLED') AND o.result->>'kind'='REFUND'
            AND o.result->>'state'=NEW.state AND o.result->>'reference'=NEW.provider_refund_id)
          OR (NEW.failure='PROVIDER_FAILED' AND o.result->>'kind'='REFUND'
            AND o.result->>'state'='FAILED' AND o.result->>'reference'=NEW.provider_refund_id)
          OR (NEW.failure='REFUSED' AND o.result->>'kind'='REFUSED' AND NEW.provider_refund_id IS NULL)
          -- Never made: the window is closed and the search ran well after the last send's lease
          -- and well after the window closed.
          OR (NEW.failure='NOT_CREATED' AND o.result->>'kind'='ABSENT' AND NEW.provider_refund_id IS NULL
            AND EXISTS(SELECT 1 FROM card_refund_blocks b WHERE b.refund_id=NEW.id
              AND o.recorded_at>=b.recorded_at+interval '10 minutes')
            AND NOT EXISTS(SELECT 1 FROM card_refund_observations x WHERE x.refund_id=NEW.id AND x.result->>'kind'='REFUND')
            AND (last_lease IS NULL OR o.recorded_at>=last_lease+interval '10 minutes')))) THEN
        RAISE EXCEPTION 'Card refund state needs its provider receipt' USING ERRCODE='CR005'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER card_refund_change BEFORE UPDATE OR DELETE ON card_refunds FOR EACH ROW EXECUTE FUNCTION protect_card_refund_change();

    CREATE FUNCTION protect_card_refund_send() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE r card_refunds%ROWTYPE; previous card_refund_sends%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Card refunds require read committed isolation'; END IF;
      SELECT * INTO STRICT r FROM card_refunds WHERE id=NEW.refund_id FOR UPDATE;
      SELECT * INTO previous FROM card_refund_sends WHERE refund_id=r.id ORDER BY ordinal DESC LIMIT 1;
      IF r.state<>'REQUESTED'
        OR EXISTS(SELECT 1 FROM card_refund_observations WHERE refund_id=r.id)
        OR EXISTS(SELECT 1 FROM card_refund_blocks WHERE refund_id=r.id)
        OR NEW.sent_at<r.created_at OR NEW.ordinal<>COALESCE(previous.ordinal,0)+1
        OR (previous.id IS NOT NULL AND (NEW.sent_at<previous.lease_until OR NEW.retry_before<>previous.retry_before))
        OR (previous.id IS NULL AND (NEW.retry_before<>NEW.sent_at+interval '23 hours'
          OR NEW.sent_at>=r.created_at+interval '23 hours')) THEN
        RAISE EXCEPTION 'Card refund send violates lease or retry window' USING ERRCODE='CR006'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER card_refund_send BEFORE INSERT ON card_refund_sends FOR EACH ROW EXECUTE FUNCTION protect_card_refund_send();

    -- Receipts must describe this refund: its payment, its amount, at most one Stripe refund.
    CREATE FUNCTION protect_card_refund_observation() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE r card_refunds%ROWTYPE; res jsonb;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Card refunds require read committed isolation'; END IF;
      SELECT * INTO STRICT r FROM card_refunds WHERE id=NEW.refund_id FOR UPDATE;
      res:=NEW.result;
      IF res->>'paymentRef' IS DISTINCT FROM r.command->>'paymentRef' THEN
        RAISE EXCEPTION 'Refund receipt names another payment' USING ERRCODE='CR007'; END IF;
      IF res->>'kind'='REFUND' THEN
        IF NOT COALESCE(res->>'state' IN ('PENDING','SUCCEEDED','FAILED','CANCELLED')
            AND res->>'reference' ~ '^re_[A-Za-z0-9]{1,120}$',false)
          OR res IS DISTINCT FROM jsonb_build_object('kind','REFUND','reference',res->>'reference',
            'paymentRef',r.command->>'paymentRef','amountCents',r.amount_cents,'state',res->>'state')
          OR (r.provider_refund_id IS NOT NULL AND res->>'reference'<>r.provider_refund_id)
          OR EXISTS(SELECT 1 FROM card_refund_observations o WHERE o.refund_id=r.id AND o.result->>'kind'='REFUND'
            AND o.result->>'reference'<>res->>'reference') THEN
          RAISE EXCEPTION 'Invalid refund receipt' USING ERRCODE='CR007'; END IF;
      ELSIF res->>'kind'='REFUSED' THEN
        IF NEW.source<>'SEND' OR NOT COALESCE(res->>'code' IN ('AMOUNT_TOO_LARGE','ALREADY_REFUNDED','DISPUTED','OTHER'),false)
          OR res IS DISTINCT FROM jsonb_build_object('kind','REFUSED','paymentRef',r.command->>'paymentRef','code',res->>'code') THEN
          RAISE EXCEPTION 'Invalid refund refusal' USING ERRCODE='CR007'; END IF;
      ELSIF res->>'kind'='ABSENT' THEN
        IF NEW.source<>'POLL' OR res IS DISTINCT FROM jsonb_build_object('kind','ABSENT','paymentRef',r.command->>'paymentRef') THEN
          RAISE EXCEPTION 'Invalid refund search' USING ERRCODE='CR007'; END IF;
      ELSE
        RAISE EXCEPTION 'Unknown refund receipt' USING ERRCODE='CR007';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER card_refund_observation BEFORE INSERT ON card_refund_observations FOR EACH ROW EXECUTE FUNCTION protect_card_refund_observation();

    -- At commit: a confirmed refund has exactly its journal, order event and revision.
    CREATE FUNCTION validate_card_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE refunded numeric; captured numeric;
    BEGIN
      IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id AND j.location_id=NEW.location_id
          AND j.source_type='CARD_REFUNDED' AND j.source_id=NEW.id AND j.created_txid=txid_current())
        OR (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id)<>2
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='PROCESSOR_CLEARING' AND p.delta_cents=-NEW.amount_cents)
        OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id WHERE p.transaction_id=NEW.journal_id
          AND a.kind='ORDER_CLEARING' AND p.delta_cents=NEW.amount_cents) THEN
        RAISE EXCEPTION 'Card refund must match its journal' USING ERRCODE='CR008'; END IF;
      SELECT COALESCE(sum(amount_cents),0) INTO refunded FROM card_refunds
        WHERE order_id=NEW.order_id AND state='SUCCEEDED' AND order_revision<=NEW.order_revision;
      SELECT COALESCE(sum(amount_cents),0) INTO captured FROM payments
        WHERE order_id=NEW.order_id AND order_revision<=NEW.order_revision;
      IF NOT EXISTS(SELECT 1 FROM order_events e JOIN order_revisions r ON r.order_id=e.order_id AND r.revision=e.revision
          WHERE e.order_id=NEW.order_id AND e.revision=NEW.order_revision AND e.type='OrderCardRefunded'
          AND (e.payload->>'refundId')::uuid=NEW.id AND (e.payload->>'paymentId')::uuid=NEW.payment_id
          AND (e.payload->>'amountCents')::numeric=NEW.amount_cents AND (e.payload->>'refundedCents')::numeric=refunded
          AND (e.payload->>'capturedCents')::numeric=captured
          AND r.snapshot->>'paymentStatus'=CASE WHEN refunded=captured THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END) THEN
        RAISE EXCEPTION 'Card refund needs its matching order event and revision' USING ERRCODE='CR008'; END IF;
      RETURN NULL;
    END $$;
    CREATE CONSTRAINT TRIGGER card_refund_consistency AFTER UPDATE ON card_refunds
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state='SUCCEEDED' AND OLD.state<>'SUCCEEDED')
      EXECUTE FUNCTION validate_card_refund();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE card_refund_blocks; DROP TABLE card_refund_observations; DROP TABLE card_refund_sends; DROP TABLE card_refunds;
    DROP FUNCTION validate_card_refund(); DROP FUNCTION protect_card_refund_observation(); DROP FUNCTION protect_card_refund_send();
    DROP FUNCTION protect_card_refund_change(); DROP FUNCTION protect_card_refund_request();
    ALTER TABLE journal_transactions DROP CONSTRAINT journal_transactions_source_type_check;
    ALTER TABLE journal_transactions ADD CONSTRAINT journal_transactions_source_type_check CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED','CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_EARNED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL'));
  `.execute(db);
}
