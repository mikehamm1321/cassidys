import { sql, type Kysely } from 'kysely';

/**
 * M7-T11: an AI phone call's transcript, one per AI order, kept only after the hub removed
 * card, bank and ID numbers, phone numbers, emails and street addresses from it. The text as
 * the agent sent it is never stored: `lines` holds the redacted lines and `content_hash` is a
 * hash of those (a hash of the original would let someone test a guessed card number).
 *
 * Deleted by the hub's daily sweep once `delete_after` passes, or sooner when the retention
 * setting is shortened. When the caller's name and number are cleared from the AI request
 * (a customer erasure, or the 90-day caller sweep, Q-52), the transcript goes with them: it
 * may name the caller, so it never outlives their details.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE ai_transcripts (
      order_id uuid PRIMARY KEY REFERENCES ai_order_requests(order_id) ON DELETE CASCADE,
      location_id uuid NOT NULL REFERENCES locations(id),
      lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 1 AND 1000),
      content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
      removed jsonb NOT NULL CHECK (jsonb_typeof(removed) = 'object'),
      stored_at timestamptz NOT NULL,
      delete_after timestamptz NOT NULL,
      CHECK (delete_after > stored_at),
      CHECK (octet_length(lines::text) <= 400000)
    );
    CREATE INDEX ai_transcripts_delete_after ON ai_transcripts(delete_after);
    CREATE INDEX ai_transcripts_location ON ai_transcripts(location_id, stored_at);

    CREATE FUNCTION ai_transcripts_follow_caller() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM ai_transcripts WHERE order_id = NEW.order_id;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ai_transcripts_follow_caller
      AFTER UPDATE OF caller_name, caller_phone ON ai_order_requests
      FOR EACH ROW WHEN (NEW.caller_name IS NULL AND NEW.caller_phone IS NULL)
      EXECUTE FUNCTION ai_transcripts_follow_caller();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER IF EXISTS ai_transcripts_follow_caller ON ai_order_requests;
    DROP FUNCTION IF EXISTS ai_transcripts_follow_caller();
    DROP TABLE IF EXISTS ai_transcripts;
  `.execute(db);
}
