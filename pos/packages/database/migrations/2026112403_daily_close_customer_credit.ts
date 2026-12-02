import { sql, type Kysely } from 'kysely';

/**
 * ADR-0019 (owner, 2026-11-24): the daily close gains one line, `totals.tenders.customerCredit`
 * (credit on customers' files spent on orders that day; not the shop's takings). The saved
 * close's shape guard (`validate_business_day_close`, 2026111005) compares a report against an
 * exact key template and refuses any other key, so it learns the new template here.
 *
 * It accepts either shape:
 * - the new one (with `customerCredit`), which this release always writes (the contract fills
 *   the line with zeros when a day has none);
 * - the shape before it, which the previous release writes: after a rollback that release can
 *   still close a day.
 * Closes already saved are untouched (the guard runs only when a close is inserted, and the
 * table refuses every update), so they stay valid; the contract reads their missing line as
 * zero. Every other check of the guard is copied unchanged from 2026111005.
 */
const tender = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const template = (withCustomerCredit: boolean) =>
  JSON.stringify({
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
        ...(withCustomerCredit ? { customerCredit: tender } : {}),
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

/** The guard of 2026111005 with its shape check given; everything else is the same text. */
const guard = (shapeOk: ReturnType<typeof sql>) => sql`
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
      IF NOT (${shapeOk}) THEN RAISE EXCEPTION 'A business-day close requires a complete report'; END IF;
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
    END $$;`;

// rollback-safe: replaces one trigger function in place (CREATE OR REPLACE, the trigger itself untouched); it accepts every report the previous guard accepted (the shape without customerCredit) plus the one with it, so the previous release can still close a day, and saved closes are never re-checked.
export async function up(db: Kysely<unknown>): Promise<void> {
  await guard(
    sql`close_report_shape(NEW.report,${sql.lit(template(true))}::jsonb)
      OR close_report_shape(NEW.report,${sql.lit(template(false))}::jsonb)`,
  ).execute(db);
}

/** Development only: the guard of 2026111005 again (a close with the new line is refused). */
export async function down(db: Kysely<unknown>): Promise<void> {
  await guard(sql`close_report_shape(NEW.report,${sql.lit(template(false))}::jsonb)`).execute(db);
}
