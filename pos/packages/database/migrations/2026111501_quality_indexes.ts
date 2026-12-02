import { sql, type Kysely } from 'kysely';

/**
 * Indexes for three reads that otherwise scan whole, ever-growing tables (quality review,
 * 2026-11-15). Only adds indexes: no row is changed or removed (retention is the owner's call).
 *
 * - production_tickets_recent_idx: the kitchen screen's "tickets touched in the last day" for one
 *   station (KitchenStore.queue). Open tickets already use production_tickets_queue_idx.
 * - outbox_events_order_job_idx: the open-orders list looks up each listed order's timed send,
 *   paper release and wall ticket jobs by payload->>'orderId' (OrderStore.list). Partial, so the
 *   much larger stream of screen updates is not indexed.
 * - outbox_events_dead_idx: the monitor counts jobs that failed for good in the last day.
 *   Partial: nearly every row has no dead_at.
 *
 * Plain CREATE INDEX: Kysely runs migrations inside a transaction, where CONCURRENTLY is not
 * allowed. On the shop's table sizes each build takes well under a second; the migration CLI
 * runs with no statement timeout in case it takes longer.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS production_tickets_recent_idx
      ON production_tickets(location_id, station_id, updated_at);
    CREATE INDEX IF NOT EXISTS outbox_events_order_job_idx
      ON outbox_events(location_id, event_type, (payload->>'orderId'))
      WHERE event_type IN ('order.fire_due', 'order.paper_due', 'order.advance_due');
    CREATE INDEX IF NOT EXISTS outbox_events_dead_idx
      ON outbox_events(dead_at)
      WHERE dead_at IS NOT NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX IF EXISTS outbox_events_dead_idx;
    DROP INDEX IF EXISTS outbox_events_order_job_idx;
    DROP INDEX IF EXISTS production_tickets_recent_idx;
  `.execute(db);
}
