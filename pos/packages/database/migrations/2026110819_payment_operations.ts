import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE payment_operations (
      id uuid PRIMARY KEY, location_id uuid NOT NULL, attempt_id uuid NOT NULL,
      kind text NOT NULL CHECK(kind IN ('CREATE','PROCESS','CAPTURE','CANCEL_READER','CANCEL_INTENT')),
      operation_key text NOT NULL CHECK(length(btrim(operation_key)) BETWEEN 1 AND 128),
      command jsonb NOT NULL, created_at timestamptz NOT NULL,
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id),
      UNIQUE(attempt_id,operation_key)
    );
    CREATE UNIQUE INDEX payment_operation_once ON payment_operations(attempt_id,kind) WHERE kind<>'PROCESS';
    CREATE UNIQUE INDEX payment_operation_provider_key ON payment_operations(
      (command->'intent'->'binding'->>'provider'),(command->'intent'->'binding'->>'environment'),
      (command->'intent'->'binding'->>'accountId'),operation_key);
    CREATE TABLE payment_operation_sends (
      id uuid PRIMARY KEY, operation_id uuid NOT NULL REFERENCES payment_operations(id),
      ordinal integer NOT NULL CHECK(ordinal>0), sent_at timestamptz NOT NULL,
      lease_until timestamptz NOT NULL, retry_before timestamptz NOT NULL,
      UNIQUE(operation_id,ordinal), UNIQUE(operation_id,id),
      CHECK(lease_until>sent_at AND lease_until<=retry_before AND lease_until<=sent_at+interval '60 seconds')
    );
    CREATE TABLE payment_operation_responses (
      send_id uuid PRIMARY KEY, operation_id uuid NOT NULL, result jsonb NOT NULL, recorded_at timestamptz NOT NULL,
      FOREIGN KEY(operation_id,send_id) REFERENCES payment_operation_sends(operation_id,id)
    );
    CREATE TABLE payment_operation_blocks (
      operation_id uuid PRIMARY KEY REFERENCES payment_operations(id),
      reason text NOT NULL CHECK(reason IN ('EXPIRED','CLOCK_REGRESSION')), recorded_at timestamptz NOT NULL
    );
    CREATE TRIGGER payment_operation_block_immutable BEFORE UPDATE OR DELETE ON payment_operation_blocks FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER payment_operation_immutable BEFORE UPDATE OR DELETE ON payment_operations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER payment_operation_send_immutable BEFORE UPDATE OR DELETE ON payment_operation_sends FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER payment_operation_response_immutable BEFORE UPDATE OR DELETE ON payment_operation_responses FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION protect_payment_operation() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Payment operations require read committed isolation'; END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=NEW.attempt_id AND location_id=NEW.location_id FOR UPDATE;
      IF a.state<>'RESERVED' OR (NEW.kind='CREATE' AND a.provider_ref IS NOT NULL) OR (NEW.kind<>'CREATE' AND a.provider_ref IS NULL) THEN
        RAISE EXCEPTION 'Payment operation needs an available attempt'; END IF;
      IF NOT COALESCE(length(btrim(NEW.command->>'adapterVersion')) BETWEEN 1 AND 128,false)
        OR NEW.command IS DISTINCT FROM jsonb_build_object('attemptId',NEW.attempt_id,'kind',NEW.kind,'key',NEW.operation_key,
          'adapterVersion',NEW.command->>'adapterVersion','locationId',NEW.location_id,'intent',a.intent,'reference',a.provider_ref) THEN
        RAISE EXCEPTION 'Payment operation must match saved reservation'; END IF;
      IF NEW.kind='PROCESS' AND EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=a.id AND o.kind='PROCESS'
        AND (SELECT count(DISTINCT r.result) FROM payment_operation_responses r WHERE r.operation_id=o.id)<>1) THEN
        RAISE EXCEPTION 'Resolve previous presentation before preparing another'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_operation_prepare BEFORE INSERT ON payment_operations FOR EACH ROW EXECUTE FUNCTION protect_payment_operation();
    CREATE FUNCTION protect_payment_operation_send() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE o payment_operations%ROWTYPE; previous payment_operation_sends%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Payment operations require read committed isolation'; END IF;
      SELECT * INTO STRICT o FROM payment_operations WHERE id=NEW.operation_id FOR UPDATE;
      SELECT * INTO previous FROM payment_operation_sends WHERE operation_id=o.id ORDER BY ordinal DESC LIMIT 1;
      IF EXISTS(SELECT 1 FROM payment_operation_responses WHERE operation_id=o.id)
        OR EXISTS(SELECT 1 FROM payment_operation_blocks WHERE operation_id=o.id)
        OR NOT EXISTS(SELECT 1 FROM payment_attempts WHERE id=o.attempt_id AND state='RESERVED')
        OR NEW.sent_at<o.created_at OR NEW.ordinal<>COALESCE(previous.ordinal,0)+1
        OR (previous.id IS NOT NULL AND (NEW.sent_at<previous.lease_until OR NEW.retry_before<>previous.retry_before))
        OR (previous.id IS NULL AND NEW.retry_before<>NEW.sent_at+interval '23 hours') THEN
        RAISE EXCEPTION 'Payment operation send violates lease or retry window'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_operation_send BEFORE INSERT ON payment_operation_sends FOR EACH ROW EXECUTE FUNCTION protect_payment_operation_send();
    CREATE FUNCTION protect_payment_operation_response() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE o payment_operations%ROWTYPE; r jsonb; expected numeric;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Payment operations require read committed isolation'; END IF;
      SELECT * INTO STRICT o FROM payment_operations WHERE id=NEW.operation_id FOR UPDATE;
      r:=NEW.result;
      IF NOT COALESCE(length(btrim(r->>'reference')) BETWEEN 1 AND 128,false)
        OR (o.kind<>'CREATE' AND r->>'reference' IS DISTINCT FROM o.command->>'reference') THEN
        RAISE EXCEPTION 'Operation response does not match command'; END IF;
      IF o.kind IN ('PROCESS','CANCEL_READER') THEN
        IF NOT COALESCE(r->>'kind'='READER' AND r->>'action' IN ('WAITING','IDLE')
          AND (r->'failure'='null'::jsonb OR r->>'failure' IN ('DECLINED','READER_UNAVAILABLE')),false)
          OR r IS DISTINCT FROM jsonb_build_object('kind','READER','reference',r->>'reference','action',r->>'action','failure',r->'failure') THEN
          RAISE EXCEPTION 'Invalid reader operation receipt'; END IF;
      ELSE
        expected:=CASE WHEN r->>'state'='CAPTURED' THEN (o.command->'intent'->>'baseCents')::numeric+(o.command->'intent'->>'tipCents')::numeric ELSE 0 END;
        IF NOT COALESCE(r->>'kind'='INTENT' AND r->>'state' IN ('PENDING','AUTHORIZED','CAPTURED','CANCELLED')
          AND r->'receivedCents'=to_jsonb(expected),false)
          OR r IS DISTINCT FROM jsonb_build_object('kind','INTENT','reference',r->>'reference','state',r->>'state','receivedCents',expected) THEN
          RAISE EXCEPTION 'Invalid intent operation receipt'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_operation_response BEFORE INSERT ON payment_operation_responses FOR EACH ROW EXECUTE FUNCTION protect_payment_operation_response();
  `.execute(db);
}
