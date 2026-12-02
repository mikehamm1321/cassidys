import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE verified_card_inbox (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      provider_name text NOT NULL CHECK(provider_name ~ '^[a-z][a-z0-9_-]{0,63}$'),
      provider_environment text NOT NULL CHECK(provider_environment IN ('TEST','LIVE')),
      provider_account_id text NOT NULL CHECK(length(btrim(provider_account_id)) BETWEEN 1 AND 128),
      source text NOT NULL CHECK(source IN ('WEBHOOK','POLL')),
      event_ref text NOT NULL CHECK(length(btrim(event_ref)) BETWEEN 1 AND 255),
      observation_hash text NOT NULL CHECK(observation_hash ~ '^[a-f0-9]{64}$'),
      observation jsonb NOT NULL,
      state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','APPLIED','EXCEPTION')),
      result jsonb NOT NULL DEFAULT 'null'::jsonb,
      failure_code text CHECK(failure_code IN ('NOT_FOUND','KEY_REUSED','CONFLICT','ORDER_UNAVAILABLE','AMOUNT_EXCEEDS_DUE','SETTLED','CLOSED')),
      recorded_at timestamptz NOT NULL, finished_at timestamptz,
      UNIQUE(provider_name,provider_environment,provider_account_id,source,event_ref),
      CHECK(COALESCE(observation->>'source'=source AND observation->>'eventRef'=event_ref
        AND observation->'capture'->>'status'='CAPTURED'
        AND observation->'capture'->>'providerAccountId'=provider_account_id
        AND observation->'capture'->'providerScope'=jsonb_build_object('provider',provider_name,'environment',provider_environment),false)),
      CHECK((state='PENDING' AND result='null'::jsonb AND failure_code IS NULL AND finished_at IS NULL)
        OR (state='EXCEPTION' AND result='null'::jsonb AND failure_code IS NOT NULL AND finished_at IS NOT NULL)
        OR (state='APPLIED' AND jsonb_typeof(result)='object' AND failure_code IS NULL AND finished_at IS NOT NULL))
    );
    CREATE INDEX verified_card_pending ON verified_card_inbox(location_id,recorded_at,id) WHERE state='PENDING';
    CREATE TRIGGER verified_card_no_delete BEFORE DELETE ON verified_card_inbox FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION protect_verified_card_observation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF (to_jsonb(NEW)-'state'-'result'-'failure_code'-'finished_at') IS DISTINCT FROM
        (to_jsonb(OLD)-'state'-'result'-'failure_code'-'finished_at') THEN
        RAISE EXCEPTION 'Verified card observation is immutable';
      END IF;
      IF OLD.state<>'PENDING' OR NEW.state NOT IN ('APPLIED','EXCEPTION') THEN
        RAISE EXCEPTION 'Verified card inbox terminal state cannot be changed';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER verified_card_update BEFORE UPDATE ON verified_card_inbox FOR EACH ROW EXECUTE FUNCTION protect_verified_card_observation();
    CREATE FUNCTION validate_verified_card_application() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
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
        AND p.order_revision=(NEW.observation->'capture'->>'expectedRevision')::integer+1) THEN
        RAISE EXCEPTION 'Verified card application must match its captured payment';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER verified_card_applied AFTER INSERT OR UPDATE ON verified_card_inbox
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.state='APPLIED') EXECUTE FUNCTION validate_verified_card_application();
  `.execute(db);
}
