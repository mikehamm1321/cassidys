import { sql, type Kysely } from 'kysely';

/** Add a namespace without relabeling or rewriting any historical financial fact. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE payments ADD COLUMN provider_name text,
      ADD COLUMN provider_environment text;
    ALTER TABLE payments ADD CONSTRAINT payment_provider_scope_shape CHECK (
      (provider_name IS NULL AND provider_environment IS NULL) OR
      (tender_type='CARD_PRESENT' AND provider_name IS NOT NULL AND provider_environment IS NOT NULL
        AND provider_name ~ '^[a-z][a-z0-9_-]{0,63}$' AND provider_environment IN ('TEST','LIVE'))
    );
    DROP INDEX captured_card_source;
    CREATE UNIQUE INDEX captured_card_legacy_source ON payments(provider_account_id,provider_ref)
      WHERE tender_type='CARD_PRESENT' AND provider_name IS NULL;
    CREATE UNIQUE INDEX captured_card_provider_source ON payments(provider_name,provider_environment,provider_account_id,provider_ref)
      WHERE tender_type='CARD_PRESENT' AND provider_name IS NOT NULL;

    CREATE FUNCTION validate_card_provider_scope() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE request_scope jsonb;
    BEGIN
      SELECT request->'providerScope' INTO STRICT request_scope FROM money_commands WHERE id=NEW.command_id;
      IF request_scope IS DISTINCT FROM (CASE WHEN NEW.provider_name IS NULL THEN NULL::jsonb
        ELSE jsonb_build_object('provider',NEW.provider_name,'environment',NEW.provider_environment) END) THEN
        RAISE EXCEPTION 'Card provider scope must match its immutable source receipt';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER card_provider_scope_consistency AFTER INSERT ON payments
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(NEW.tender_type='CARD_PRESENT')
      EXECUTE FUNCTION validate_card_provider_scope();
  `.execute(db);
}
