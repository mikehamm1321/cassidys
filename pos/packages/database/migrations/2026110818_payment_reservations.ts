import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE payment_attempts (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id), order_id uuid NOT NULL,
      request_key text NOT NULL CHECK(length(btrim(request_key)) BETWEEN 1 AND 128),
      request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'), intent jsonb NOT NULL, actor jsonb NOT NULL,
      base_cents bigint NOT NULL CHECK(base_cents BETWEEN 1 AND 9007199254740991),
      tip_cents bigint NOT NULL CHECK(tip_cents BETWEEN 0 AND 9007199254740991 AND base_cents+tip_cents<=9007199254740991),
      provider_name text NOT NULL CHECK(provider_name ~ '^[a-z][a-z0-9_-]{0,63}$'),
      provider_environment text NOT NULL CHECK(provider_environment IN ('TEST','LIVE')),
      provider_account_id text NOT NULL CHECK(length(btrim(provider_account_id)) BETWEEN 1 AND 128),
      state text NOT NULL CHECK(state IN ('RESERVED','CANCELLED','CAPTURED')), version integer NOT NULL CHECK(version>0),
      provider_ref text CHECK(length(btrim(provider_ref)) BETWEEN 1 AND 128), payment_id uuid,
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
      UNIQUE(location_id,id), UNIQUE(location_id,request_key),
      FOREIGN KEY(location_id,order_id) REFERENCES orders(location_id,id),
      FOREIGN KEY(location_id,payment_id) REFERENCES payments(location_id,id) DEFERRABLE INITIALLY DEFERRED,
      CHECK((state='RESERVED' AND payment_id IS NULL) OR (state='CANCELLED' AND provider_ref IS NOT NULL AND payment_id IS NULL)
        OR (state='CAPTURED' AND provider_ref IS NOT NULL AND payment_id IS NOT NULL)),
      CHECK(COALESCE((intent->>'attemptId')::uuid=id AND (intent->>'orderId')::uuid=order_id
        AND (intent->>'baseCents')::numeric=base_cents AND (intent->>'tipCents')::numeric=tip_cents
        AND intent->'binding'->>'provider'=provider_name AND intent->'binding'->>'environment'=provider_environment
        AND intent->'binding'->>'accountId'=provider_account_id AND intent->>'currency'='usd'
        AND intent->>'captureMode' IN ('MANUAL','AUTOMATIC') AND (intent->>'expectedRevision')::integer>0
        AND length(btrim(intent->'binding'->>'readerId')) BETWEEN 1 AND 128
        AND length(btrim(intent->'binding'->>'terminalLocationId')) BETWEEN 1 AND 128
        AND (actor->>'employeeId')::uuid IS NOT NULL AND (actor->>'deviceId')::uuid IS NOT NULL,false))
    );
    CREATE UNIQUE INDEX payment_attempt_provider_ref ON payment_attempts(provider_name,provider_environment,provider_account_id,provider_ref) WHERE provider_ref IS NOT NULL;
    CREATE INDEX payment_attempt_reserved ON payment_attempts(order_id) WHERE state='RESERVED';
    CREATE TABLE payment_attempt_events (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, attempt_id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
      event_key text NOT NULL, type text NOT NULL CHECK(type IN ('RESERVED','REFERENCE_BOUND','CANCELLED','CAPTURED')),
      payload jsonb NOT NULL, recorded_at timestamptz NOT NULL,
      UNIQUE(attempt_id,version), UNIQUE(attempt_id,event_key),
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id)
    );
    CREATE TRIGGER payment_attempt_event_immutable BEFORE UPDATE OR DELETE ON payment_attempt_events FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER payment_attempt_no_delete BEFORE DELETE ON payment_attempts FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION protect_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Payment reservations require read committed isolation'; END IF;
      IF TG_OP='INSERT' THEN
        IF NEW.state<>'RESERVED' OR NEW.version<>1 OR NEW.provider_ref IS NOT NULL OR NEW.payment_id IS NOT NULL THEN
          RAISE EXCEPTION 'Payment attempt must start with an unbound reservation'; END IF;
        RETURN NEW;
      END IF;
      IF (to_jsonb(NEW)-'state'-'version'-'provider_ref'-'payment_id'-'updated_at') IS DISTINCT FROM
        (to_jsonb(OLD)-'state'-'version'-'provider_ref'-'payment_id'-'updated_at') THEN RAISE EXCEPTION 'Payment attempt intent is immutable'; END IF;
      IF OLD.state<>'RESERVED' OR NEW.version<>OLD.version+1
        OR (OLD.provider_ref IS NOT NULL AND NEW.provider_ref IS DISTINCT FROM OLD.provider_ref)
        OR (NEW.state='RESERVED' AND (OLD.provider_ref IS NOT NULL OR NEW.provider_ref IS NULL)) THEN
        RAISE EXCEPTION 'Invalid payment attempt transition'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_attempt_update BEFORE INSERT OR UPDATE ON payment_attempts FOR EACH ROW EXECUTE FUNCTION protect_payment_attempt();
    ALTER TABLE payments ADD COLUMN attempt_id uuid,
      ADD FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id) DEFERRABLE INITIALLY DEFERRED,
      ADD CHECK(attempt_id IS NULL OR tender_type='CARD_PRESENT');
    CREATE UNIQUE INDEX payment_attempt_capture_once ON payments(attempt_id) WHERE attempt_id IS NOT NULL;
    CREATE FUNCTION protect_payment_attempt_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.provider_ref IS NULL OR NEW.provider_name IS NULL THEN RETURN NEW; END IF;
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Payment reservations require read committed isolation'; END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(NEW.provider_name,
        NEW.provider_environment,NEW.provider_account_id,NEW.provider_ref)::text,0));
      IF TG_TABLE_NAME='payments' THEN
        IF EXISTS(SELECT 1 FROM payment_attempts a WHERE a.provider_name=NEW.provider_name
          AND a.provider_environment=NEW.provider_environment AND a.provider_account_id=NEW.provider_account_id
          AND a.provider_ref=NEW.provider_ref AND a.id IS DISTINCT FROM NEW.attempt_id) THEN
          RAISE EXCEPTION 'Provider capture must identify its reserved attempt'; END IF;
      ELSE
        IF EXISTS(SELECT 1 FROM payments p WHERE p.provider_name=NEW.provider_name
          AND p.provider_environment=NEW.provider_environment AND p.provider_account_id=NEW.provider_account_id
          AND p.provider_ref=NEW.provider_ref AND p.attempt_id IS DISTINCT FROM NEW.id) THEN
          RAISE EXCEPTION 'Provider capture must identify its reserved attempt'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_attempt_source BEFORE INSERT OR UPDATE ON payment_attempts
      FOR EACH ROW EXECUTE FUNCTION protect_payment_attempt_source();
    CREATE TRIGGER payment_capture_source BEFORE INSERT ON payments
      FOR EACH ROW EXECUTE FUNCTION protect_payment_attempt_source();
    CREATE FUNCTION validate_payment_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE; e payment_attempt_events%ROWTYPE; attempt_key uuid;
    BEGIN
      IF TG_TABLE_NAME='payment_attempt_events' THEN attempt_key:=NEW.attempt_id; ELSE attempt_key:=NEW.id; END IF;
      IF TG_TABLE_NAME='payment_attempts' THEN
        SELECT * INTO STRICT e FROM payment_attempt_events WHERE attempt_id=NEW.id AND version=NEW.version;
        IF e.recorded_at<>NEW.updated_at OR e.location_id<>NEW.location_id
          OR e.payload IS DISTINCT FROM jsonb_build_object('state',NEW.state,'reference',NEW.provider_ref,'paymentId',NEW.payment_id)
          OR e.type<>(CASE WHEN NEW.state<>'RESERVED' THEN NEW.state WHEN NEW.provider_ref IS NULL THEN 'RESERVED' ELSE 'REFERENCE_BOUND' END) THEN
          RAISE EXCEPTION 'Payment attempt needs its matching append-only event'; END IF;
      END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=attempt_key;
      SELECT * INTO STRICT e FROM payment_attempt_events WHERE attempt_id=a.id AND version=a.version;
      IF (SELECT count(*) FROM payment_attempt_events WHERE attempt_id=a.id)<>a.version
        OR e.recorded_at<>a.updated_at OR e.location_id<>a.location_id
        OR e.payload IS DISTINCT FROM jsonb_build_object('state',a.state,'reference',a.provider_ref,'paymentId',a.payment_id)
        OR e.type<>(CASE WHEN a.state<>'RESERVED' THEN a.state WHEN a.provider_ref IS NULL THEN 'RESERVED' ELSE 'REFERENCE_BOUND' END) THEN
        RAISE EXCEPTION 'Payment attempt needs its matching append-only event'; END IF;
      IF a.state='CAPTURED' AND NOT EXISTS(SELECT 1 FROM payments p WHERE p.id=a.payment_id AND p.attempt_id=a.id
        AND p.location_id=a.location_id AND p.order_id=a.order_id AND p.amount_cents=a.base_cents AND p.tip_cents=a.tip_cents
        AND p.provider_name=a.provider_name AND p.provider_environment=a.provider_environment
        AND p.provider_account_id=a.provider_account_id AND p.provider_ref=a.provider_ref) THEN
        RAISE EXCEPTION 'Captured reservation must match its payment'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER payment_attempt_consistency AFTER INSERT OR UPDATE ON payment_attempts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_payment_attempt();
    CREATE CONSTRAINT TRIGGER payment_attempt_event_consistency AFTER INSERT ON payment_attempt_events
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_payment_attempt();
    CREATE FUNCTION validate_payment_attempt_capture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.attempt_id IS NULL THEN
        IF EXISTS(SELECT 1 FROM money_commands c WHERE c.id=NEW.command_id AND c.request ? 'attemptId') THEN
          RAISE EXCEPTION 'Payment must match its captured reservation'; END IF;
        RETURN NEW;
      END IF;
      IF NOT EXISTS(SELECT 1 FROM payment_attempts a JOIN money_commands c ON c.id=NEW.command_id
        WHERE a.id=NEW.attempt_id AND a.payment_id=NEW.id AND a.state='CAPTURED'
        AND a.location_id=NEW.location_id AND a.order_id=NEW.order_id AND a.base_cents=NEW.amount_cents AND a.tip_cents=NEW.tip_cents
        AND a.provider_name=NEW.provider_name AND a.provider_environment=NEW.provider_environment
        AND a.provider_account_id=NEW.provider_account_id AND a.provider_ref=NEW.provider_ref
        AND (c.request->>'attemptId')::uuid=a.id
        AND (c.request->>'reservationRevision')::integer=(a.intent->>'expectedRevision')::integer) THEN RAISE EXCEPTION 'Payment must match its captured reservation'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER payment_attempt_capture AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CARD_PRESENT') EXECUTE FUNCTION validate_payment_attempt_capture();
    CREATE OR REPLACE FUNCTION validate_verified_card_application() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM payments p WHERE p.id=(NEW.result->>'paymentId')::uuid
        AND p.location_id=NEW.location_id AND p.command_id=(NEW.result->>'commandId')::uuid
        AND p.order_revision=(NEW.result->>'orderRevision')::integer
        AND p.tender_type='CARD_PRESENT' AND p.state='CAPTURED'
        AND p.provider_name=NEW.provider_name AND p.provider_environment=NEW.provider_environment
        AND p.provider_account_id=NEW.provider_account_id AND p.provider_ref=NEW.observation->'capture'->>'providerRef'
        AND p.order_id=(NEW.observation->'capture'->>'orderId')::uuid
        AND p.amount_cents=(NEW.observation->'capture'->>'amountCents')::numeric
        AND p.tip_cents=(NEW.observation->'capture'->>'tipCents')::numeric
        AND p.captured_at=(NEW.observation->'capture'->>'capturedAt')::timestamptz
        AND (CASE WHEN NEW.observation->'capture' ? 'attemptId' THEN
          EXISTS(SELECT 1 FROM payment_attempts a WHERE a.id=p.attempt_id AND a.id=(NEW.observation->'capture'->>'attemptId')::uuid
            AND a.payment_id=p.id AND a.state='CAPTURED' AND (a.intent->>'expectedRevision')::integer=(NEW.observation->'capture'->>'expectedRevision')::integer)
          ELSE p.attempt_id IS NULL AND p.order_revision=(NEW.observation->'capture'->>'expectedRevision')::integer+1 END)) THEN
        RAISE EXCEPTION 'Verified card application must match its captured payment';
      END IF;
      RETURN NEW;
    END $$;
    CREATE FUNCTION check_payment_reserved_balance() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE order_key uuid; available numeric; reserved numeric; paid numeric; status text;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Payment reservations require read committed isolation'; END IF;
      order_key := NEW.order_id;
      SELECT total_cents,fulfillment_status INTO available,status FROM orders WHERE id=order_key FOR UPDATE;
      SELECT COALESCE(sum(base_cents),0) INTO reserved FROM payment_attempts WHERE order_id=order_key AND state='RESERVED';
      SELECT COALESCE(sum(amount_cents),0) INTO paid FROM payments WHERE order_id=order_key;
      IF (reserved>0 AND (available IS NULL OR status IN ('DRAFT','CANCELLED','COMPLETED')))
        OR reserved+paid>available THEN RAISE EXCEPTION 'Payment reservations exceed available order balance'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER payment_reserved_attempt_balance AFTER INSERT OR UPDATE ON payment_attempts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_payment_reserved_balance();
    CREATE CONSTRAINT TRIGGER payment_reserved_capture_balance AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_payment_reserved_balance();
    CREATE FUNCTION protect_reserved_order() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Payment reservations require read committed isolation'; END IF;
      IF (NEW.total_cents IS DISTINCT FROM OLD.total_cents OR NEW.fulfillment_status IN ('CANCELLED','COMPLETED'))
        AND EXISTS(SELECT 1 FROM payment_attempts WHERE order_id=NEW.id AND state='RESERVED') THEN
        RAISE EXCEPTION 'Resolve payment reservation before changing order total or closing order'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER protect_reserved_order BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION protect_reserved_order();
  `.execute(db);
}
