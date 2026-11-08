import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE driver_shifts ADD CONSTRAINT driver_shift_employee_key UNIQUE(location_id,id,employee_id);
    CREATE TABLE driver_cash_states (
      shift_id uuid PRIMARY KEY, location_id uuid NOT NULL, version integer NOT NULL CHECK(version >= 0),
      settled_at timestamptz, UNIQUE(location_id,shift_id),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_shifts(location_id,id)
    );
    CREATE TABLE money_commands (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id), shift_id uuid,
      command_key text NOT NULL CHECK(length(command_key) BETWEEN 1 AND 256),
      command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'),
      type text NOT NULL CHECK(type IN ('CREATE_DRAWER','ISSUE_BANK','HAND_IN','DECLARE_CASH_TIPS','CAPTURE_CASH','PAY_CARD_TIPS','SETTLE')),
      request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'), result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
      actor_id uuid NOT NULL, device_id text NOT NULL, recorded_at timestamptz NOT NULL,
      created_txid bigint NOT NULL DEFAULT txid_current(),
      UNIQUE(location_id,id), UNIQUE(location_id,command_key), UNIQUE(location_id,id,shift_id),
      FOREIGN KEY(location_id,shift_id) REFERENCES driver_shifts(location_id,id)
    );
    CREATE TABLE driver_cash_movements (
      sequence bigserial PRIMARY KEY, id uuid NOT NULL UNIQUE, location_id uuid NOT NULL,
      shift_id uuid NOT NULL, driver_id uuid NOT NULL, command_id uuid NOT NULL,
      payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
      drawer_id uuid, journal_id uuid, recorded_at timestamptz NOT NULL,
      UNIQUE(command_id),
      FOREIGN KEY(location_id,command_id,shift_id) REFERENCES money_commands(location_id,id,shift_id),
      FOREIGN KEY(location_id,shift_id,driver_id) REFERENCES driver_shifts(location_id,id,employee_id),
      FOREIGN KEY(location_id,drawer_id) REFERENCES cash_drawers(location_id,id),
      FOREIGN KEY(location_id,journal_id) REFERENCES journal_transactions(location_id,id),
      CHECK(COALESCE(payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN','CASH_TIPS_DECLARED'),false)),
      CHECK(COALESCE(jsonb_typeof(payload->'amountCents')='number' AND (payload->>'amountCents')::numeric BETWEEN 1 AND 9007199254740991
        AND (payload->>'amountCents')::numeric=trunc((payload->>'amountCents')::numeric),false)),
      CHECK(COALESCE((payload->>'type'='CASH_TIPS_DECLARED' AND drawer_id IS NULL AND journal_id IS NULL
         AND payload - 'type' - 'amountCents' = '{}'::jsonb) OR
        (payload->>'type' IN ('BANK_ISSUED','CASH_HANDED_IN') AND drawer_id IS NOT NULL AND journal_id IS NOT NULL
         AND payload - 'type' - 'amountCents' - 'drawerId' = '{}'::jsonb
         AND (payload->>'drawerId')::uuid=drawer_id),false))
    );
    CREATE INDEX driver_cash_history ON driver_cash_movements(location_id,shift_id,sequence);
    CREATE FUNCTION validate_cash_movement() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c money_commands%ROWTYPE; expected_type text; expected_payload jsonb; driver_delta bigint;
    BEGIN
      SELECT * INTO STRICT c FROM money_commands WHERE id=NEW.command_id;
      IF c.created_txid <> txid_current() OR c.recorded_at <> NEW.recorded_at THEN
        RAISE EXCEPTION 'Cash facts must be created with their command';
      END IF;
      expected_type := CASE c.type WHEN 'ISSUE_BANK' THEN 'BANK_ISSUED'
        WHEN 'HAND_IN' THEN 'CASH_HANDED_IN' WHEN 'DECLARE_CASH_TIPS' THEN 'CASH_TIPS_DECLARED' END;
      expected_payload := jsonb_build_object('type',expected_type,'amountCents',c.request->'amountCents');
      IF c.type IN ('ISSUE_BANK','HAND_IN') THEN
        expected_payload := expected_payload || jsonb_build_object('drawerId',c.request->'drawerId');
      END IF;
      IF expected_type IS NULL OR NEW.payload IS DISTINCT FROM expected_payload
        OR c.request->>'type' IS DISTINCT FROM c.type
        OR (c.request->>'shiftId')::uuid IS DISTINCT FROM NEW.shift_id THEN
        RAISE EXCEPTION 'Cash fact contradicts its command';
      END IF;
      IF NEW.journal_id IS NOT NULL THEN
        IF NOT EXISTS(SELECT 1 FROM journal_transactions j WHERE j.id=NEW.journal_id
          AND j.source_id=c.id AND j.source_type=expected_type AND j.created_txid=txid_current()
          AND j.actor_id=c.actor_id AND j.device_id=c.device_id) THEN
          RAISE EXCEPTION 'Cash fact must reference its own journal';
        END IF;
        driver_delta := (NEW.payload->>'amountCents')::bigint * CASE WHEN c.type='ISSUE_BANK' THEN 1 ELSE -1 END;
        IF (SELECT count(*) FROM journal_postings WHERE transaction_id=NEW.journal_id) <> 2
          OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id
            WHERE p.transaction_id=NEW.journal_id AND a.kind='DRIVER_CASH' AND a.shift_id=NEW.shift_id AND p.delta_cents=driver_delta)
          OR NOT EXISTS(SELECT 1 FROM journal_postings p JOIN money_accounts a ON a.id=p.account_id
            WHERE p.transaction_id=NEW.journal_id AND a.kind='DRAWER_CASH' AND a.drawer_id=NEW.drawer_id AND p.delta_cents=-driver_delta) THEN
          RAISE EXCEPTION 'Cash fact must match journal postings';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER cash_movement_consistency AFTER INSERT ON driver_cash_movements
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_cash_movement();
    CREATE TRIGGER money_commands_append_only BEFORE UPDATE OR DELETE ON money_commands
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
    CREATE TRIGGER driver_cash_movements_append_only BEFORE UPDATE OR DELETE ON driver_cash_movements
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
  `.execute(db);
}
