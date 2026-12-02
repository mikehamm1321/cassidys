import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE delivery_run_stops
      ADD COLUMN failed_at timestamptz,
      ADD COLUMN failure_reason text,
      ADD COLUMN resolved_at timestamptz,
      ADD COLUMN resolution text,
      ADD COLUMN resolution_reason text,
      ADD COLUMN resolved_snapshot jsonb,
      ADD CONSTRAINT delivery_failure_pair CHECK (
        (failed_at IS NULL AND failure_reason IS NULL) OR
        (failed_at IS NOT NULL AND failure_reason IS NOT NULL AND length(btrim(failure_reason)) BETWEEN 1 AND 200 AND delivered_at IS NULL)),
      ADD CONSTRAINT delivery_resolution_complete CHECK (
        (resolution IS NULL AND resolved_at IS NULL AND resolution_reason IS NULL AND resolved_snapshot IS NULL) OR
        (resolution IS NOT NULL AND resolution IN ('RETRY','CANCEL') AND failed_at IS NOT NULL AND resolved_at IS NOT NULL AND resolved_at >= failed_at AND
         resolution_reason IS NOT NULL AND length(btrim(resolution_reason)) BETWEEN 1 AND 200 AND resolved_snapshot IS NOT NULL AND jsonb_typeof(resolved_snapshot)='object' AND NOT active));
    ALTER TABLE delivery_events DROP CONSTRAINT delivery_events_event_type_check;
    ALTER TABLE delivery_events ADD CONSTRAINT delivery_events_event_type_check
      CHECK(event_type IN ('DEPART','DELIVER','RETURN','REPORT_FAILURE','RESOLVE_RETRY','RESOLVE_CANCEL'));
  `.execute(db);
}
