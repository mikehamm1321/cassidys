import { sql, type Kysely } from 'kysely';

/**
 * M6-T10b: a manager can release a card reader the hub still holds. The ordinary release
 * is unchanged (a finished payment, a fresh idle reading, a confirmed reader cancel). With a
 * recorded manager release two of those are relaxed, never the fresh idle reading:
 * - the payment may be final at Stripe only (a saved CAPTURED or CANCELLED reading) while
 *   the hub's own booking is still stuck;
 * - an unconfirmed reader cancel is accepted once it was stopped for good (a block row:
 *   nothing sends it again) and its last send is at least ten minutes past its lease, so
 *   no cancel can still land on the next customer's card. A manager's release stops it
 *   with the new block reason MANAGER_STOPPED, allowed on reader cancels only.
 * The function is replaced in place (it only allows more, and only with a manager record),
 * so the previous release keeps working on this database.
 *
 * Also: a reservation may be cancelled without an intent reference when staff asked to
 * cancel it and nothing was ever prepared for the reader (the card payment that never
 * reached Stripe). The old check required a reference on every cancelled attempt.
 *
 * Two more guards for the same tools:
 * - no presentation is prepared, and none already prepared is sent, once staff asked to
 *   cancel (a cancel must never be followed by a card prompt);
 * - nothing is sent to a reader for an attempt whose claim on it was released (the reader
 *   may already be serving the next customer).
 */
// rollback-safe: the attempt check only gets looser (a cancelled attempt may have no reference), and the previous release never reads such an attempt (it is neither reserved nor holding a reader). The two new guards refuse only what the previous release never does (a presentation after a cancel request, a reader send after release), and it treats any block row as final, whatever its reason. After `down`, a reader whose cancel a manager stopped stays held until that cancel is answered: roll forward again to release it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='payment_attempts'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) LIKE '%CANCELLED%provider_ref IS NOT NULL%' LOOP
        EXECUTE format('ALTER TABLE payment_attempts DROP CONSTRAINT %I',c.conname);
      END LOOP;
    END $$;
    ALTER TABLE payment_attempts ADD CONSTRAINT payment_attempts_state_shape CHECK(
      (state='RESERVED' AND payment_id IS NULL) OR (state='CANCELLED' AND payment_id IS NULL)
      OR (state='CAPTURED' AND provider_ref IS NOT NULL AND payment_id IS NOT NULL));
    CREATE FUNCTION protect_unpresented_cancel() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.state='CANCELLED' AND NEW.provider_ref IS NULL AND (
        NOT EXISTS(SELECT 1 FROM checkout_cancel_requests r WHERE r.attempt_id=NEW.id)
        OR EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=NEW.id AND o.kind<>'CREATE')) THEN
        RAISE EXCEPTION 'A reservation without an intent is cancelled only on request and before anything was presented'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_attempt_unpresented_cancel BEFORE UPDATE ON payment_attempts
      FOR EACH ROW EXECUTE FUNCTION protect_unpresented_cancel();
    DO $$ DECLARE c record; BEGIN
      FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='payment_operation_blocks'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) LIKE '%CLOCK_REGRESSION%' LOOP
        EXECUTE format('ALTER TABLE payment_operation_blocks DROP CONSTRAINT %I',c.conname);
      END LOOP;
    END $$;
    ALTER TABLE payment_operation_blocks ADD CONSTRAINT payment_operation_blocks_reason_check
      CHECK(reason IN ('EXPIRED','CLOCK_REGRESSION','MANAGER_STOPPED'));
    CREATE FUNCTION protect_payment_operation_block() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.reason='MANAGER_STOPPED' AND NOT EXISTS(SELECT 1 FROM payment_operations o
        WHERE o.id=NEW.operation_id AND o.kind='CANCEL_READER') THEN
        RAISE EXCEPTION 'Only a reader cancel can be stopped by a manager'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER payment_operation_block_check BEFORE INSERT ON payment_operation_blocks
      FOR EACH ROW EXECUTE FUNCTION protect_payment_operation_block();
    CREATE OR REPLACE FUNCTION protect_payment_operation() RETURNS trigger LANGUAGE plpgsql AS $$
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
      -- T03a2b5a: every presentation belongs to the current generation (1, or a staff retry request).
      IF NEW.kind='PROCESS' AND NEW.operation_key IS DISTINCT FROM a.id::text||':PROCESS:'||(SELECT COALESCE(max(generation),1)
          FROM checkout_presentation_requests WHERE attempt_id=a.id)::text THEN
        RAISE EXCEPTION 'Presentation must use the current generation key'; END IF;
      -- M6-T10b: the cancel request locks the same attempt row, so one of the two wins cleanly.
      IF NEW.kind='PROCESS' AND EXISTS(SELECT 1 FROM checkout_cancel_requests WHERE attempt_id=a.id) THEN
        RAISE EXCEPTION 'No presentation after a cancel request'; END IF;
      RETURN NEW;
    END $$;
    CREATE OR REPLACE FUNCTION protect_payment_operation_send() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE o payment_operations%ROWTYPE; previous payment_operation_sends%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'Payment operations require read committed isolation'; END IF;
      SELECT * INTO STRICT o FROM payment_operations WHERE id=NEW.operation_id FOR UPDATE;
      -- M6-T10b: a presentation already prepared is not sent (again) once staff asked to
      -- cancel. The attempt row is locked like the cancel request locks it, and before the
      -- claim (the order every release uses), so one of the two wins cleanly.
      IF o.kind='PROCESS' THEN
        PERFORM 1 FROM payment_attempts WHERE id=o.attempt_id FOR UPDATE;
        IF EXISTS(SELECT 1 FROM checkout_cancel_requests WHERE attempt_id=o.attempt_id) THEN
          RAISE EXCEPTION 'No presentation is sent after a cancel request'; END IF;
      END IF;
      PERFORM 1 FROM checkout_reader_claims WHERE attempt_id=o.attempt_id FOR UPDATE;
      SELECT * INTO previous FROM payment_operation_sends WHERE operation_id=o.id ORDER BY ordinal DESC LIMIT 1;
      IF EXISTS(SELECT 1 FROM payment_operation_responses WHERE operation_id=o.id)
        OR EXISTS(SELECT 1 FROM payment_operation_blocks WHERE operation_id=o.id)
        OR (NOT EXISTS(SELECT 1 FROM payment_attempts WHERE id=o.attempt_id AND state='RESERVED') AND NOT checkout_terminal_reader_retry(o.id))
        OR NEW.sent_at<o.created_at OR NEW.ordinal<>COALESCE(previous.ordinal,0)+1
        OR (previous.id IS NOT NULL AND (NEW.sent_at<previous.lease_until OR NEW.retry_before<>previous.retry_before))
        OR (previous.id IS NULL AND NEW.retry_before<>NEW.sent_at+interval '23 hours') THEN
        RAISE EXCEPTION 'Payment operation send violates lease or retry window'; END IF;
      -- M6-T10b: a released reader may already serve the next customer.
      IF o.kind IN ('PROCESS','CANCEL_READER') AND EXISTS(SELECT 1 FROM checkout_reader_claims c
        WHERE c.attempt_id=o.attempt_id AND c.release_observation_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Nothing is sent to a reader this payment released'; END IF;
      RETURN NEW;
    END $$;
    CREATE TABLE checkout_reader_releases (
      attempt_id uuid PRIMARY KEY, location_id uuid NOT NULL, observation_id uuid NOT NULL,
      released_by uuid NOT NULL REFERENCES employees(id),
      device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 64),
      recorded_at timestamptz NOT NULL,
      FOREIGN KEY(location_id,attempt_id,observation_id) REFERENCES checkout_observations(location_id,attempt_id,id)
    );
    CREATE TRIGGER checkout_reader_release_immutable BEFORE UPDATE OR DELETE ON checkout_reader_releases
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE OR REPLACE FUNCTION protect_checkout_reader_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE; proof checkout_observations%ROWTYPE; manager boolean; last_lease timestamptz;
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
      SELECT * INTO proof FROM checkout_observations p WHERE p.id=NEW.release_observation_id
        AND p.attempt_id=a.id AND p.location_id=a.location_id;
      -- A manager's release is for exactly this reading, taken just before it was recorded.
      manager:=EXISTS(SELECT 1 FROM checkout_reader_releases m WHERE m.attempt_id=a.id
        AND m.observation_id=NEW.release_observation_id
        AND proof.recorded_at BETWEEN m.recorded_at-interval '1 minute' AND m.recorded_at);
      IF proof.id IS NULL OR proof.attempt_version<>a.version
        OR NOT COALESCE(proof.result->>'kind'='READER' AND proof.result->>'action'='IDLE'
          AND proof.result->>'failure' IS DISTINCT FROM 'READER_UNAVAILABLE',false)
        OR (a.state='RESERVED' AND NOT (manager AND EXISTS(SELECT 1 FROM checkout_observations p WHERE p.attempt_id=a.id
          AND p.result->>'kind'='INTENT' AND p.result->>'state' IN ('CAPTURED','CANCELLED')))) THEN
        RAISE EXCEPTION 'Reader release needs terminal payment, fresh idle proof and resolved cancellation'; END IF;
      IF EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=a.id AND o.kind='CANCEL_READER'
          AND EXISTS(SELECT 1 FROM payment_operation_sends s WHERE s.operation_id=o.id)
          AND NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=o.id GROUP BY r.operation_id
            HAVING count(DISTINCT r.result)=1 AND bool_and(r.result->>'kind'='READER' AND r.result->>'action'='IDLE'))) THEN
        SELECT max(s.lease_until) INTO last_lease FROM payment_operation_sends s
          JOIN payment_operations o ON o.id=s.operation_id WHERE o.attempt_id=a.id AND o.kind='CANCEL_READER';
        -- Stopped for good (a block: nothing sends it again) and long past its last lease.
        IF NOT (manager AND proof.recorded_at>=last_lease+interval '10 minutes'
          AND NOT EXISTS(SELECT 1 FROM payment_operations o WHERE o.attempt_id=a.id AND o.kind='CANCEL_READER'
            AND NOT EXISTS(SELECT 1 FROM payment_operation_blocks b WHERE b.operation_id=o.id))) THEN
          RAISE EXCEPTION 'Reader release needs terminal payment, fresh idle proof and resolved cancellation'; END IF;
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION protect_checkout_reader_claim() RETURNS trigger LANGUAGE plpgsql AS $$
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
    CREATE OR REPLACE FUNCTION protect_payment_operation() RETURNS trigger LANGUAGE plpgsql AS $$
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
      IF NEW.kind='PROCESS' AND NEW.operation_key IS DISTINCT FROM a.id::text||':PROCESS:'||(SELECT COALESCE(max(generation),1)
          FROM checkout_presentation_requests WHERE attempt_id=a.id)::text THEN
        RAISE EXCEPTION 'Presentation must use the current generation key'; END IF;
      RETURN NEW;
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
    DROP TRIGGER payment_operation_block_check ON payment_operation_blocks;
    DROP FUNCTION protect_payment_operation_block();
    -- Blocks are immutable, so manager stops recorded meanwhile stay; new ones are refused.
    ALTER TABLE payment_operation_blocks DROP CONSTRAINT payment_operation_blocks_reason_check;
    ALTER TABLE payment_operation_blocks ADD CONSTRAINT payment_operation_blocks_reason_check
      CHECK(reason IN ('EXPIRED','CLOCK_REGRESSION')) NOT VALID;
    DROP TABLE checkout_reader_releases;
    DROP TRIGGER payment_attempt_unpresented_cancel ON payment_attempts;
    DROP FUNCTION protect_unpresented_cancel();
  `.execute(db);
}
