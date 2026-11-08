import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE cash_drawers (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 80),
      active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(location_id,id), UNIQUE(location_id,name)
    );
    CREATE TABLE money_accounts (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      kind text NOT NULL CHECK(kind IN ('DRAWER_CASH','DRIVER_CASH','DRIVER_TIPS_PAYABLE',
        'ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY')),
      drawer_id uuid, shift_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(location_id,id),
      FOREIGN KEY(location_id,drawer_id) REFERENCES cash_drawers(location_id,id),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_shifts(location_id,id),
      CHECK ((kind='DRAWER_CASH' AND drawer_id IS NOT NULL AND shift_id IS NULL) OR
        (kind IN ('DRIVER_CASH','DRIVER_TIPS_PAYABLE') AND shift_id IS NOT NULL AND drawer_id IS NULL) OR
        (kind IN ('ORDER_CLEARING','PROCESSOR_CLEARING','CASH_VARIANCE','OPENING_EQUITY') AND drawer_id IS NULL AND shift_id IS NULL))
    );
    CREATE UNIQUE INDEX money_system_account ON money_accounts(location_id,kind) WHERE drawer_id IS NULL AND shift_id IS NULL;
    CREATE UNIQUE INDEX money_drawer_account ON money_accounts(location_id,kind,drawer_id) WHERE drawer_id IS NOT NULL;
    CREATE UNIQUE INDEX money_driver_account ON money_accounts(location_id,kind,shift_id) WHERE shift_id IS NOT NULL;
    CREATE TABLE journal_transactions (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      command_key text NOT NULL CHECK(length(command_key) BETWEEN 1 AND 256),
      command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'),
      source_type text NOT NULL CHECK(source_type IN ('DRAWER_OPEN','BANK_ISSUED','CASH_CAPTURED',
        'CASH_HANDED_IN','CARD_CAPTURED','CARD_TIP_PAID','CASH_VARIANCE','REVERSAL')),
      source_id uuid NOT NULL, reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 200),
      business_date date NOT NULL, recorded_at timestamptz NOT NULL,
      created_txid bigint NOT NULL DEFAULT txid_current(),
      actor_id uuid NOT NULL, device_id text NOT NULL CHECK(length(device_id) BETWEEN 1 AND 64),
      UNIQUE(location_id,id), UNIQUE(location_id,command_key), UNIQUE(location_id,source_type,source_id)
    );
    CREATE TABLE journal_postings (
      transaction_id uuid NOT NULL, location_id uuid NOT NULL, position integer NOT NULL CHECK(position BETWEEN 1 AND 32),
      account_id uuid NOT NULL, delta_cents bigint NOT NULL CHECK(delta_cents <> 0 AND delta_cents BETWEEN -9007199254740991 AND 9007199254740991),
      PRIMARY KEY(transaction_id,position), UNIQUE(transaction_id,account_id),
      FOREIGN KEY(location_id,transaction_id) REFERENCES journal_transactions(location_id,id),
      FOREIGN KEY(location_id,account_id) REFERENCES money_accounts(location_id,id)
    );
    CREATE INDEX journal_account_history ON journal_postings(account_id,transaction_id);
    CREATE INDEX journal_location_history ON journal_transactions(location_id,recorded_at,id);
    CREATE FUNCTION prevent_late_journal_posting() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE parent_txid bigint;
    BEGIN
      SELECT created_txid INTO parent_txid FROM journal_transactions
        WHERE id=NEW.transaction_id AND location_id=NEW.location_id;
      IF parent_txid IS DISTINCT FROM txid_current() THEN
        RAISE EXCEPTION 'Cannot append postings to a committed journal' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER journal_postings_same_transaction BEFORE INSERT ON journal_postings
      FOR EACH ROW EXECUTE FUNCTION prevent_late_journal_posting();
    CREATE TRIGGER money_accounts_append_only BEFORE UPDATE OR DELETE ON money_accounts
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER journal_transactions_append_only BEFORE UPDATE OR DELETE ON journal_transactions
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER journal_postings_append_only BEFORE UPDATE OR DELETE ON journal_postings
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE FUNCTION check_journal_balance() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE target uuid; amount numeric; count_rows integer;
    BEGIN
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Money writes require read committed isolation' USING ERRCODE='23514';
      END IF;
      IF TG_TABLE_NAME='journal_transactions' THEN target := NEW.id; ELSE target := NEW.transaction_id; END IF;
      PERFORM id FROM locations WHERE id=NEW.location_id FOR UPDATE;
      SELECT count(*), COALESCE(sum(delta_cents),0) INTO count_rows,amount FROM journal_postings WHERE transaction_id=target;
      IF count_rows < 2 OR amount <> 0 THEN
        RAISE EXCEPTION 'Journal must have at least two balanced postings' USING ERRCODE='23514';
      END IF;
      IF EXISTS (SELECT p.account_id FROM journal_postings p
        WHERE p.account_id IN (SELECT account_id FROM journal_postings WHERE transaction_id=target)
        GROUP BY p.account_id HAVING abs(sum(p.delta_cents)) > 9007199254740991) THEN
        RAISE EXCEPTION 'Journal account balance exceeds safe cents' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER journal_balanced_transaction AFTER INSERT ON journal_transactions
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balance();
    CREATE CONSTRAINT TRIGGER journal_balanced_posting AFTER INSERT ON journal_postings
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balance();
  `.execute(db);
}
