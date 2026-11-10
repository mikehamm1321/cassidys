import { sql, type Kysely } from 'kysely';

// Exact immutable wire shape. The SQL guard validates types/keys and safe integer leaves;
// application parsing and the hand-computed report tests remain the money-math authority.
const tender = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const shape = JSON.stringify({
  status: '',
  businessDate: '',
  timeZone: '',
  cutoff: '',
  periodStart: '',
  periodEnd: '',
  asOf: '',
  generatedAt: '',
  noSaleCount: 0,
  totals: {
    sales: {
      orders: 0,
      grossCents: 0,
      discountCents: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
      averageCents: 0,
      voidedOrders: 0,
      voidedCents: 0,
      byType: [{ type: '', orders: 0 }],
    },
    tenders: {
      cash: tender,
      credit: tender,
      online: tender,
      otherCard: tender,
      testCard: tender,
      shopNetCents: 0,
      shopRefundedCents: 0,
      counterCashCents: 0,
      driverCashCents: 0,
    },
    register: { movementCents: 0, bankIssuedCents: 0, handedInCents: 0, cardTipsPaidCents: 0 },
    earlierOrderChanges: {
      orders: 0,
      netCents: 0,
      taxCents: 0,
      feeCents: 0,
      totalCents: 0,
      voidedOrders: 0,
      voidedCents: 0,
    },
  },
});

// rollback-safe: keep closed days and guards forever; down only disables new closes.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS business_days (
      id uuid PRIMARY KEY, location_id uuid NOT NULL REFERENCES locations(id),
      business_date date NOT NULL, closed_at timestamptz NOT NULL,
      actor_id uuid NOT NULL REFERENCES employees(id), device_id uuid NOT NULL REFERENCES devices(id),
      employee_name text NOT NULL CHECK(length(employee_name)>0),
      command_key text NOT NULL, command_hash text NOT NULL,
      report jsonb NOT NULL CHECK(COALESCE(report->>'status'='PREVIEW' AND jsonb_typeof(report->'totals')='object',false)),
      created_txid bigint NOT NULL DEFAULT txid_current(),
      UNIQUE(location_id,business_date), UNIQUE(location_id,command_key)
    );
    DROP TRIGGER IF EXISTS business_days_disabled ON business_days;
    DROP TRIGGER IF EXISTS business_days_immutable ON business_days;
    CREATE TRIGGER business_days_immutable BEFORE UPDATE OR DELETE ON business_days
      FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

    CREATE OR REPLACE FUNCTION business_day_gate(p_location uuid) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$
      SELECT hashtextextended('cassidys-business-day:'||p_location::text,0)
    $$;
    CREATE OR REPLACE FUNCTION assert_business_day_open(p_location uuid,p_at timestamptz,p_ledger_date date DEFAULT NULL)
    RETURNS void LANGUAGE plpgsql AS $$
    DECLARE actual_day date;
    BEGIN
      IF current_setting('transaction_isolation')<>'read committed' THEN
        IF p_ledger_date IS NOT NULL THEN
          RAISE EXCEPTION 'Money writes require read committed isolation' USING ERRCODE='PBD02';
        END IF;
        RAISE EXCEPTION 'Business-day writes require read committed isolation' USING ERRCODE='PBD02';
      END IF;
      PERFORM pg_advisory_xact_lock_shared(business_day_gate(p_location));
      -- A separate statement after the wait observes a close that committed while we waited.
      SELECT ((p_at AT TIME ZONE timezone)-business_day_cutoff::text::interval)::date INTO actual_day
        FROM locations WHERE id=p_location;
      IF EXISTS(SELECT 1 FROM business_days WHERE location_id=p_location
          AND (business_date=actual_day OR business_date=p_ledger_date)) THEN
        RAISE EXCEPTION 'This business day is closed; new records need an open business day' USING ERRCODE='PBD01';
      END IF;
    END $$;
    CREATE OR REPLACE FUNCTION guard_assigned_business_date() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE actual_day date;
    BEGIN
      IF TG_OP='UPDATE' THEN
        IF OLD.business_date IS NOT NULL AND NEW.business_date IS DISTINCT FROM OLD.business_date THEN
          RAISE EXCEPTION 'An assigned business date cannot change';
        END IF;
        IF NEW.business_date IS NOT DISTINCT FROM OLD.business_date THEN RETURN NEW; END IF;
      END IF;
      IF NEW.business_date IS NOT NULL THEN
        SELECT ((NEW.updated_at AT TIME ZONE timezone)-business_day_cutoff::text::interval)::date INTO actual_day FROM locations WHERE id=NEW.location_id;
        IF NEW.business_date IS DISTINCT FROM actual_day THEN RAISE EXCEPTION 'An initial business date must match its recorded day'; END IF;
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS assigned_business_date_guard ON orders;
    CREATE TRIGGER assigned_business_date_guard BEFORE INSERT OR UPDATE OF business_date ON orders
      FOR EACH ROW EXECUTE FUNCTION guard_assigned_business_date();
    CREATE OR REPLACE FUNCTION guard_business_day_write() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE location uuid;
    BEGIN
      IF TG_TABLE_NAME='orders' THEN
        IF TG_OP='UPDATE' THEN
          IF NEW.business_date IS NOT DISTINCT FROM OLD.business_date THEN RETURN NEW; END IF;
        END IF;
        IF NEW.business_date IS NOT NULL THEN PERFORM assert_business_day_open(NEW.location_id,NEW.updated_at,NEW.business_date); END IF;
      ELSIF TG_TABLE_NAME='order_revisions' THEN
        SELECT location_id INTO STRICT location FROM orders WHERE id=NEW.order_id;
        IF EXISTS(SELECT 1 FROM orders WHERE id=NEW.order_id AND revision=NEW.revision
          AND business_date::text IS DISTINCT FROM NEW.snapshot->>'businessDate') THEN
          RAISE EXCEPTION 'Order revision business date must match its projection';
        END IF;
        PERFORM assert_business_day_open(location,NEW.created_at);
      ELSIF TG_TABLE_NAME='journal_transactions' THEN
        PERFORM assert_business_day_open(NEW.location_id,NEW.recorded_at,NEW.business_date);
      ELSIF TG_TABLE_NAME='drawer_opens' THEN
        IF NEW.reason='NO_SALE' THEN PERFORM assert_business_day_open(NEW.location_id,NEW.requested_at); END IF;
      ELSE
        -- Reservations and refund intents must commit before any provider work can start.
        PERFORM assert_business_day_open(NEW.location_id,NEW.created_at);
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS business_day_order_guard ON order_revisions;
    DROP TRIGGER IF EXISTS business_day_assignment_guard ON orders;
    CREATE CONSTRAINT TRIGGER business_day_assignment_guard AFTER INSERT OR UPDATE ON orders
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();
    CREATE CONSTRAINT TRIGGER business_day_order_guard AFTER INSERT ON order_revisions
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();
    DROP TRIGGER IF EXISTS business_day_journal_guard ON journal_transactions;
    CREATE CONSTRAINT TRIGGER business_day_journal_guard AFTER INSERT ON journal_transactions
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();
    DROP TRIGGER IF EXISTS business_day_drawer_guard ON drawer_opens;
    CREATE CONSTRAINT TRIGGER business_day_drawer_guard AFTER INSERT ON drawer_opens
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();
    DROP TRIGGER IF EXISTS business_day_reservation_guard ON payment_attempts;
    CREATE CONSTRAINT TRIGGER business_day_reservation_guard AFTER INSERT ON payment_attempts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();
    DROP TRIGGER IF EXISTS business_day_refund_guard ON card_refunds;
    CREATE CONSTRAINT TRIGGER business_day_refund_guard AFTER INSERT ON card_refunds
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION guard_business_day_write();

    CREATE OR REPLACE FUNCTION close_report_shape(value jsonb,template jsonb,field text DEFAULT '') RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
    DECLARE item record; element jsonb;
    BEGIN
      IF jsonb_typeof(value) IS DISTINCT FROM jsonb_typeof(template) THEN RETURN false; END IF;
      IF jsonb_typeof(template)='object' THEN
        IF (SELECT count(*) FROM jsonb_object_keys(value))<>(SELECT count(*) FROM jsonb_object_keys(template)) THEN RETURN false; END IF;
        FOR item IN SELECT * FROM jsonb_each(template) LOOP
          IF NOT close_report_shape(value->item.key,item.value,item.key) THEN RETURN false; END IF;
        END LOOP;
      ELSIF jsonb_typeof(template)='array' THEN
        FOR element IN SELECT * FROM jsonb_array_elements(value) LOOP
          IF NOT close_report_shape(element,template->0) THEN RETURN false; END IF;
        END LOOP;
      ELSIF jsonb_typeof(template)='number' THEN
        IF abs(value::text::numeric)>9007199254740991 OR value::text::numeric%1<>0
          OR (field IN ('orders','voidedOrders','noSaleCount') AND value::text::numeric<0) THEN RETURN false; END IF;
      END IF;
      RETURN true;
    END $$;
    CREATE OR REPLACE FUNCTION validate_business_day_close() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE gate bigint; start_at timestamptz; end_at timestamptz; loc record; stamp text;
    BEGIN
      gate:=business_day_gate(NEW.location_id);
      IF current_setting('transaction_isolation')<>'read committed' OR NOT EXISTS(
        SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted
        AND mode='ExclusiveLock' AND objsubid=1 AND classid=((gate>>32)&4294967295)::oid
        AND objid=(gate&4294967295)::oid AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) THEN
        RAISE EXCEPTION 'A business-day close requires its exclusive gate and read committed isolation';
      END IF;
      -- Ownership may have come from a session lock; retain it until this transaction ends,
      -- including when a caller forces deferred checks early and unlocks the session.
      PERFORM pg_advisory_xact_lock(gate);
      IF NOT close_report_shape(NEW.report,${sql.lit(shape)}::jsonb) THEN RAISE EXCEPTION 'A business-day close requires a complete report'; END IF;
      FOREACH stamp IN ARRAY ARRAY['periodStart','periodEnd','asOf','generatedAt'] LOOP
        IF NEW.report->>stamp IS DISTINCT FROM to_char((NEW.report->>stamp)::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') THEN
          RAISE EXCEPTION 'A business-day close requires canonical ISO timestamps';
        END IF;
      END LOOP;
      SELECT timezone,business_day_cutoff INTO STRICT loc FROM locations WHERE id=NEW.location_id;
      start_at:=(NEW.business_date+loc.business_day_cutoff::time) AT TIME ZONE loc.timezone;
      end_at:=((NEW.business_date+1)+loc.business_day_cutoff::time) AT TIME ZONE loc.timezone;
      IF NEW.created_txid<>txid_current() OR NEW.report->>'businessDate' IS DISTINCT FROM NEW.business_date::text
        OR (NEW.report->>'generatedAt')::timestamptz IS DISTINCT FROM NEW.closed_at
        OR NEW.report->>'timeZone' IS DISTINCT FROM loc.timezone
        OR (NEW.report->>'cutoff')::time IS DISTINCT FROM loc.business_day_cutoff::time
        OR (NEW.report->>'periodStart')::timestamptz IS DISTINCT FROM start_at
        OR (NEW.report->>'periodEnd')::timestamptz IS DISTINCT FROM end_at
        OR (NEW.report->>'asOf')::timestamptz IS DISTINCT FROM LEAST(NEW.closed_at,end_at-interval '1 millisecond')
        OR NEW.closed_at<start_at
        OR NOT EXISTS(SELECT 1 FROM employees WHERE id=NEW.actor_id AND location_id=NEW.location_id)
        OR NOT EXISTS(SELECT 1 FROM devices WHERE id=NEW.device_id AND location_id=NEW.location_id)
        OR NOT EXISTS(SELECT 1 FROM audit_logs WHERE location_id=NEW.location_id AND action='BUSINESS_DAY_CLOSED'
          AND target_type='business_day' AND target_id=NEW.id::text AND actor_employee_id=NEW.actor_id AND device_id=NEW.device_id AND occurred_at=NEW.closed_at)
        OR NOT EXISTS(SELECT 1 FROM outbox_events WHERE location_id=NEW.location_id AND topic='money.'||NEW.location_id::text
          AND event_type='business-day.closed' AND payload->>'closeId'=NEW.id::text AND payload->>'businessDate'=NEW.business_date::text)
        THEN RAISE EXCEPTION 'A business day needs its final report, actor and audit'; END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS business_day_close_guard ON business_days;
    CREATE CONSTRAINT TRIGGER business_day_close_guard AFTER INSERT ON business_days
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_business_day_close();
    UPDATE roles SET permissions=permissions||'["DAY_CLOSE"]'::jsonb
      WHERE id IN ('MANAGER','OWNER') AND NOT permissions @> '["DAY_CLOSE"]'::jsonb;
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE OR REPLACE FUNCTION refuse_business_day_close() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'New closes disabled by rollback'; END $$;
    CREATE TRIGGER business_days_disabled BEFORE INSERT ON business_days
      FOR EACH ROW EXECUTE FUNCTION refuse_business_day_close();`.execute(db);
}
