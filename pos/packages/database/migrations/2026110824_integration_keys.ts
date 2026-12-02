import { sql, type Kysely } from 'kysely';

/**
 * M7-T03a: API keys for integrations (the AI phone agent, later web orders). The hub
 * keeps only a SHA-256 hash and a short prefix for the owner to tell keys apart; the
 * key itself is shown once at creation. A key belongs to one location and one scope
 * and can be revoked; nothing deletes key rows (revocations stay on record).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE integration_keys (
      id uuid PRIMARY KEY,
      location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
      scope text NOT NULL CHECK (scope IN ('ai-orders', 'web-orders')),
      key_prefix text NOT NULL CHECK (key_prefix ~ '^cpk_[A-Za-z0-9_-]{6}$'),
      key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL,
      revoked_at timestamptz,
      last_used_at timestamptz
    );
    CREATE INDEX integration_keys_location ON integration_keys(location_id);
    CREATE TRIGGER integration_keys_no_delete BEFORE DELETE ON integration_keys
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    -- Only two changes are allowed: revoking once, and recording use. A revoked key can
    -- never come back, and the hash, scope, location and name never change.
    CREATE FUNCTION integration_key_guard() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW.location_id IS DISTINCT FROM OLD.location_id
        OR NEW.name IS DISTINCT FROM OLD.name OR NEW.scope IS DISTINCT FROM OLD.scope
        OR NEW.key_prefix IS DISTINCT FROM OLD.key_prefix OR NEW.key_hash IS DISTINCT FROM OLD.key_hash
        OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'integration keys cannot be changed, only revoked';
      END IF;
      IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
        RAISE EXCEPTION 'a revoked integration key stays revoked';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER integration_keys_guard BEFORE UPDATE ON integration_keys
      FOR EACH ROW EXECUTE FUNCTION integration_key_guard();
  `.execute(db);
}
