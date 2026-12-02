import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE verified_card_inbox DROP CONSTRAINT verified_card_inbox_source_check;
    ALTER TABLE verified_card_inbox ADD CONSTRAINT verified_card_inbox_source_check CHECK(source IN ('WEBHOOK','POLL','OPERATION'));
    CREATE TABLE checkout_observations (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, attempt_id uuid NOT NULL,
      attempt_version integer NOT NULL CHECK(attempt_version>0), ordinal integer NOT NULL CHECK(ordinal>0),
      observation_key text NOT NULL CHECK(length(btrim(observation_key)) BETWEEN 1 AND 128),
      result jsonb NOT NULL, recorded_at timestamptz NOT NULL,
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id),
      UNIQUE(attempt_id,observation_key), UNIQUE(attempt_id,ordinal), UNIQUE(location_id,attempt_id,id)
    );
    CREATE TABLE checkout_reader_claims (
      attempt_id uuid PRIMARY KEY, location_id uuid NOT NULL,
      provider_name text NOT NULL, provider_environment text NOT NULL, provider_account_id text NOT NULL,
      reader_id text NOT NULL, acquired_at timestamptz NOT NULL, release_observation_id uuid,
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id),
      FOREIGN KEY(location_id,attempt_id,release_observation_id) REFERENCES checkout_observations(location_id,attempt_id,id)
    );
    CREATE UNIQUE INDEX checkout_reader_exclusive ON checkout_reader_claims(provider_name,provider_environment,provider_account_id,reader_id)
      WHERE release_observation_id IS NULL;
    CREATE TABLE checkout_cancel_requests (
      attempt_id uuid PRIMARY KEY, location_id uuid NOT NULL,
      request_key text NOT NULL CHECK(length(btrim(request_key)) BETWEEN 1 AND 128),
      actor jsonb NOT NULL, recorded_at timestamptz NOT NULL,
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id), UNIQUE(location_id,request_key),
      CHECK(COALESCE((actor->>'employeeId')::uuid IS NOT NULL AND (actor->>'deviceId')::uuid IS NOT NULL,false)),
      CHECK(actor=jsonb_build_object('employeeId',(actor->>'employeeId')::uuid,'deviceId',(actor->>'deviceId')::uuid))
    );
    CREATE TRIGGER checkout_observation_immutable BEFORE UPDATE OR DELETE ON checkout_observations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER checkout_cancel_immutable BEFORE UPDATE OR DELETE ON checkout_cancel_requests FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER checkout_reader_no_delete BEFORE DELETE ON checkout_reader_claims FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION checkout_terminal_reader_retry(target_operation_id uuid) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
      PERFORM 1 FROM checkout_reader_claims c JOIN payment_operations o ON o.attempt_id=c.attempt_id WHERE o.id=target_operation_id FOR UPDATE OF c;
      RETURN EXISTS(SELECT 1 FROM payment_operations o JOIN payment_attempts a ON a.id=o.attempt_id
        JOIN checkout_reader_claims c ON c.attempt_id=a.id
        WHERE o.id=target_operation_id AND o.kind='CANCEL_READER' AND a.state IN ('CAPTURED','CANCELLED') AND c.release_observation_id IS NULL);
    END $$;
    CREATE OR REPLACE FUNCTION protect_payment_operation_send() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE o payment_operations%ROWTYPE; previous payment_operation_sends%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Payment operations require read committed isolation'; END IF;
      SELECT * INTO STRICT o FROM payment_operations WHERE id=NEW.operation_id FOR UPDATE;
      PERFORM 1 FROM checkout_reader_claims WHERE attempt_id=o.attempt_id FOR UPDATE;
      SELECT * INTO previous FROM payment_operation_sends WHERE operation_id=o.id ORDER BY ordinal DESC LIMIT 1;
      IF EXISTS(SELECT 1 FROM payment_operation_responses WHERE operation_id=o.id)
        OR EXISTS(SELECT 1 FROM payment_operation_blocks WHERE operation_id=o.id)
        OR (NOT EXISTS(SELECT 1 FROM payment_attempts WHERE id=o.attempt_id AND state='RESERVED') AND NOT checkout_terminal_reader_retry(o.id))
        OR NEW.sent_at<o.created_at OR NEW.ordinal<>COALESCE(previous.ordinal,0)+1
        OR (previous.id IS NOT NULL AND (NEW.sent_at<previous.lease_until OR NEW.retry_before<>previous.retry_before))
        OR (previous.id IS NULL AND NEW.retry_before<>NEW.sent_at+interval '23 hours') THEN
        RAISE EXCEPTION 'Payment operation send violates lease or retry window'; END IF;
      RETURN NEW;
    END $$;
    CREATE FUNCTION protect_checkout_observation() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE; r jsonb; expected numeric;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Checkout recovery requires read committed isolation'; END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=NEW.attempt_id AND location_id=NEW.location_id FOR UPDATE;
      r:=NEW.result;
      IF a.provider_ref IS NULL OR r->>'reference' IS DISTINCT FROM a.provider_ref
        OR NEW.attempt_version<>a.version OR NEW.ordinal<>(SELECT COALESCE(max(ordinal),0)+1 FROM checkout_observations WHERE attempt_id=a.id) THEN
        RAISE EXCEPTION 'Observation must match original attempt and sequence'; END IF;
      IF r->>'kind'='READER' THEN
        IF NOT COALESCE(r->>'action' IN ('WAITING','IDLE') AND (r->'failure'='null'::jsonb OR r->>'failure' IN ('DECLINED','READER_UNAVAILABLE')),false)
          OR r IS DISTINCT FROM jsonb_build_object('kind','READER','reference',a.provider_ref,'action',r->>'action','failure',r->'failure') THEN
          RAISE EXCEPTION 'Invalid normalized reader observation'; END IF;
      ELSE
        expected:=CASE WHEN r->>'state'='CAPTURED' THEN a.base_cents+a.tip_cents ELSE 0 END;
        IF NOT COALESCE(r->>'kind'='INTENT' AND r->>'state' IN ('PENDING','AUTHORIZED','CAPTURED','CANCELLED') AND r->'receivedCents'=to_jsonb(expected),false)
          OR r IS DISTINCT FROM jsonb_build_object('kind','INTENT','reference',a.provider_ref,'state',r->>'state','receivedCents',expected) THEN
          RAISE EXCEPTION 'Invalid normalized intent observation'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER checkout_observation_check BEFORE INSERT ON checkout_observations FOR EACH ROW EXECUTE FUNCTION protect_checkout_observation();
    CREATE FUNCTION protect_checkout_capture_evidence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.state='CANCELLED' AND EXISTS(SELECT 1 FROM checkout_observations p WHERE p.attempt_id=NEW.id
        AND p.result->>'kind'='INTENT' AND p.result->>'state'='CAPTURED') THEN
        RAISE EXCEPTION 'Resolve saved capture observation before cancelling reservation'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER checkout_terminal_evidence BEFORE UPDATE ON payment_attempts FOR EACH ROW EXECUTE FUNCTION protect_checkout_capture_evidence();
    CREATE FUNCTION protect_checkout_reader_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Checkout recovery requires read committed isolation'; END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=NEW.attempt_id AND location_id=NEW.location_id FOR UPDATE;
      IF TG_OP='INSERT' THEN
        IF a.state<>'RESERVED' OR NEW.release_observation_id IS NOT NULL OR NEW.provider_name<>a.provider_name
          OR NEW.provider_environment<>a.provider_environment OR NEW.provider_account_id<>a.provider_account_id
          OR NEW.reader_id IS DISTINCT FROM a.intent->'binding'->>'readerId' THEN
          RAISE EXCEPTION 'Reader claim must match reserved attempt'; END IF;
        RETURN NEW;
      END IF;
      IF OLD.release_observation_id IS NOT NULL OR NEW.release_observation_id IS NULL
        OR (to_jsonb(NEW)-'release_observation_id') IS DISTINCT FROM (to_jsonb(OLD)-'release_observation_id') THEN
        RAISE EXCEPTION 'Reader ownership is immutable except verified release'; END IF;
      IF a.state='RESERVED' OR NOT EXISTS(SELECT 1 FROM checkout_observations p WHERE p.id=NEW.release_observation_id
        AND p.attempt_id=a.id AND p.location_id=a.location_id AND p.attempt_version=a.version
        AND p.result->>'kind'='READER' AND p.result->>'action'='IDLE' AND p.result->>'failure' IS DISTINCT FROM 'READER_UNAVAILABLE')
        OR EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=a.id AND o.kind='CANCEL_READER'
          AND EXISTS(SELECT 1 FROM payment_operation_sends s WHERE s.operation_id=o.id)
          AND NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=o.id GROUP BY r.operation_id
            HAVING count(DISTINCT r.result)=1 AND bool_and(r.result->>'kind'='READER' AND r.result->>'action'='IDLE'))) THEN
        RAISE EXCEPTION 'Reader release needs terminal payment, fresh idle proof and resolved cancellation'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER checkout_reader_claim_check BEFORE INSERT OR UPDATE ON checkout_reader_claims FOR EACH ROW EXECUTE FUNCTION protect_checkout_reader_claim();
  `.execute(db);
}
