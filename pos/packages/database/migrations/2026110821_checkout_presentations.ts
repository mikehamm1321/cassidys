import { sql, type Kysely } from 'kysely';

/**
 * M6-T03a2b5a: explicit staff-authorized card presentation after a proven decline.
 *
 * A Stripe decline leaves the PaymentIntent waiting for a payment method; the customer
 * may present the same intent again only after reconciliation and explicit staff
 * action (PAYMENTS_SPEC "Decline permits another presentation…"). Each retry is an
 * immutable request for presentation generation n (n >= 2). The gateway then sends a
 * PROCESS operation keyed `<attempt>:PROCESS:<n>`; it never creates a new charge.
 *
 * The database, not the caller, enforces the rule twice:
 * 1. A presentation request is accepted only for the next generation, while the attempt
 *    is open (reserved, provider reference, no cancel request, no capture/cancel
 *    operation, no non-PENDING intent ever observed), after the previous generation's
 *    PROCESS has exactly one consistent receipt, and with fresh evidence: an intent
 *    PENDING and a reader DECLINED observation whose reads STARTED after that receipt
 *    (`observed_after`), with no newer reader observation that is not a decline.
 * 2. A PROCESS operation can be prepared only under the current generation's key, so
 *    no presentation exists without its request row.
 *
 * Refusals use their own SQLSTATE so the gateway can tell them apart:
 * CP001 attempt no longer open · CP002 previous presentation unresolved ·
 * CP003 evidence missing or stale · CP004 not the next generation.
 *
 * `checkout_observations.observed_after` (nullable, additive) is the attempt's highest
 * observation ordinal when the provider read began. A read that started before a
 * receipt cannot prove anything about the presentation that receipt acknowledged.
 * The database cannot see when a read really started: it trusts the stamp, which only
 * the hub gateway writes (cursor taken after replaying receipts, before the read), and
 * checks only that it precedes the row's own ordinal.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE checkout_observations ADD COLUMN observed_after integer
      CHECK(observed_after IS NULL OR (observed_after>=0 AND observed_after<ordinal));
    CREATE TABLE checkout_presentation_requests (
      attempt_id uuid NOT NULL, location_id uuid NOT NULL,
      generation integer NOT NULL CHECK(generation>=2),
      request_key text NOT NULL CHECK(length(btrim(request_key)) BETWEEN 1 AND 128),
      actor jsonb NOT NULL,
      reader_observation_id uuid NOT NULL, intent_observation_id uuid NOT NULL,
      recorded_at timestamptz NOT NULL,
      PRIMARY KEY(attempt_id,generation), UNIQUE(location_id,request_key),
      FOREIGN KEY(location_id,attempt_id) REFERENCES payment_attempts(location_id,id),
      FOREIGN KEY(location_id,attempt_id,reader_observation_id) REFERENCES checkout_observations(location_id,attempt_id,id),
      FOREIGN KEY(location_id,attempt_id,intent_observation_id) REFERENCES checkout_observations(location_id,attempt_id,id),
      CHECK(COALESCE((actor->>'employeeId')::uuid IS NOT NULL AND (actor->>'deviceId')::uuid IS NOT NULL,false)),
      CHECK(actor=jsonb_build_object('employeeId',(actor->>'employeeId')::uuid,'deviceId',(actor->>'deviceId')::uuid))
    );
    CREATE TRIGGER checkout_presentation_immutable BEFORE UPDATE OR DELETE ON checkout_presentation_requests
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION protect_checkout_presentation() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE a payment_attempts%ROWTYPE; prev payment_operations%ROWTYPE;
      receipt checkout_observations%ROWTYPE; rd checkout_observations%ROWTYPE; it checkout_observations%ROWTYPE;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Checkout recovery requires read committed isolation'; END IF;
      SELECT * INTO STRICT a FROM payment_attempts WHERE id=NEW.attempt_id AND location_id=NEW.location_id FOR UPDATE;
      IF a.state<>'RESERVED' OR a.provider_ref IS NULL
        OR EXISTS(SELECT 1 FROM checkout_cancel_requests WHERE attempt_id=a.id)
        OR EXISTS(SELECT 1 FROM payment_operations WHERE attempt_id=a.id AND kind IN ('CAPTURE','CANCEL_READER','CANCEL_INTENT'))
        OR EXISTS(SELECT 1 FROM checkout_observations WHERE attempt_id=a.id
          AND result->>'kind'='INTENT' AND result->>'state'<>'PENDING') THEN
        RAISE EXCEPTION 'Presentation retry needs an open, uncancelled reserved attempt' USING ERRCODE='CP001'; END IF;
      IF NEW.generation<>(SELECT COALESCE(max(generation),1)+1 FROM checkout_presentation_requests WHERE attempt_id=a.id) THEN
        RAISE EXCEPTION 'Presentation retry must request the next generation' USING ERRCODE='CP004'; END IF;
      SELECT * INTO prev FROM payment_operations WHERE attempt_id=a.id AND kind='PROCESS'
        AND operation_key=a.id::text||':PROCESS:'||(NEW.generation-1)::text;
      IF prev.id IS NULL OR NOT EXISTS(SELECT 1 FROM payment_operation_responses r WHERE r.operation_id=prev.id
          GROUP BY r.operation_id HAVING count(DISTINCT r.result)=1) THEN
        RAISE EXCEPTION 'Previous presentation has no consistent receipt' USING ERRCODE='CP002'; END IF;
      SELECT * INTO receipt FROM checkout_observations WHERE attempt_id=a.id AND observation_key='operation:'||prev.id::text;
      SELECT * INTO rd FROM checkout_observations WHERE id=NEW.reader_observation_id AND attempt_id=a.id;
      SELECT * INTO it FROM checkout_observations WHERE id=NEW.intent_observation_id AND attempt_id=a.id;
      IF receipt.id IS NULL OR rd.id IS NULL OR it.id IS NULL
        OR rd.observed_after IS NULL OR rd.observed_after<receipt.ordinal
        OR it.observed_after IS NULL OR it.observed_after<receipt.ordinal
        OR rd.result->>'kind'<>'READER' OR rd.result->>'failure' IS DISTINCT FROM 'DECLINED'
        OR it.result->>'kind'<>'INTENT' OR it.result->>'state'<>'PENDING'
        OR EXISTS(SELECT 1 FROM checkout_observations o WHERE o.attempt_id=a.id AND o.ordinal>rd.ordinal
          AND o.result->>'kind'='READER' AND o.result->>'failure' IS DISTINCT FROM 'DECLINED') THEN
        RAISE EXCEPTION 'Presentation retry needs fresh decline evidence after the previous presentation' USING ERRCODE='CP003'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER checkout_presentation_check BEFORE INSERT ON checkout_presentation_requests
      FOR EACH ROW EXECUTE FUNCTION protect_checkout_presentation();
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
      RETURN NEW;
    END $$;
  `.execute(db);
}
