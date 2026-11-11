import { sql, type Kysely } from 'kysely';

/**
 * M6-T13: what the card processor says for a business day, entered or imported by a manager
 * (terminal batch totals, and when known the fees and the bank deposit). Append-only: a
 * correction is a new revision of the day, the earlier ones stay for the audit. The current
 * entry is the highest revision.
 *
 * Read-only against the POS's money: no trigger, key or write here touches tenders, refunds,
 * the ledger or a closed day, and a closed day can still receive its settlement (deposits
 * arrive days later). No card data: batches hold totals only, and the hub refuses any text
 * that looks like a card number before it gets here. The imported file itself is not kept,
 * only its SHA-256.
 */
// rollback-safe: one new table and its own trigger; the previous release never reads it. down keeps every entry and only refuses new ones.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS card_settlements (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      business_date date NOT NULL, revision integer NOT NULL CHECK(revision>=1),
      source text NOT NULL CHECK(source IN ('MANUAL','synthetic-batch-v1')),
      file_digest text CHECK(file_digest ~ '^[a-f0-9]{64}$'),
      batches jsonb NOT NULL CHECK(jsonb_typeof(batches)='array' AND jsonb_array_length(batches) BETWEEN 1 AND 20),
      reason text CHECK(length(reason) BETWEEN 1 AND 200),
      employee_id uuid NOT NULL REFERENCES employees(id), device_id uuid NOT NULL REFERENCES devices(id),
      employee_name text NOT NULL CHECK(length(employee_name)>0),
      entered_at timestamptz NOT NULL,
      command_key text NOT NULL, command_hash text NOT NULL,
      created_txid bigint NOT NULL DEFAULT txid_current(),
      UNIQUE(location_id,business_date,revision), UNIQUE(location_id,command_key),
      CHECK((source='MANUAL')=(file_digest IS NULL)),
      CHECK(revision=1 OR reason IS NOT NULL)
    );
    DROP TRIGGER IF EXISTS card_settlements_disabled ON card_settlements;
    DROP TRIGGER IF EXISTS card_settlements_append_only ON card_settlements;
    CREATE TRIGGER card_settlements_append_only BEFORE UPDATE OR DELETE ON card_settlements
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE OR REPLACE FUNCTION refuse_card_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Card settlement entries disabled by rollback'; END $$;
    CREATE TRIGGER card_settlements_disabled BEFORE INSERT ON card_settlements
      FOR EACH ROW EXECUTE FUNCTION refuse_card_settlement();`.execute(db);
}
