/**
 * Where a running (or stopped) load test's orders stand, from its own database: a debugging
 * aid for a stuck or failed run. Read-only.
 *
 *   node --import tsx src/load/peek.ts            (TEST_DATABASE_URL and TEST_DATABASE_SUFFIX set)
 */
import { createDb, sql } from '@cassidys/database';
import { testDatabaseName } from '@cassidys/testing';
import { DB_SUITE, databaseBaseUrl } from './seed';

const base = new URL(databaseBaseUrl());
base.pathname = `/${testDatabaseName(DB_SUITE)}`;
const db = createDb({
  connectionString: base.toString(),
  max: 1,
  applicationName: 'cassidys-load-peek',
});
const show = async (title: string, query: ReturnType<typeof sql>) => {
  console.info(title);
  console.table((await query.execute(db)).rows);
};
try {
  await show(
    'orders',
    sql`SELECT fulfillment_type, fulfillment_status, payment_status, count(*)::int AS n FROM orders GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
  );
  await show(
    'print jobs',
    sql`SELECT status, checked_outcome, count(*)::int AS n FROM print_jobs GROUP BY 1, 2`,
  );
  await show('delivery runs', sql`SELECT status, count(*)::int AS n FROM delivery_runs GROUP BY 1`);
  await show('driver shifts', sql`SELECT status, availability, version FROM driver_shifts`);
  await show(
    'outbox waiting',
    sql`SELECT event_type, count(*)::int AS n FROM outbox_events WHERE published_at IS NULL AND dead_at IS NULL GROUP BY 1`,
  );
  await show(
    'open kitchen tickets',
    sql`SELECT s.mode, t.kind, t.status, count(*)::int AS n FROM production_tickets t JOIN kitchen_stations s ON s.id = t.station_id WHERE t.purpose = 'PRODUCTION' GROUP BY 1, 2, 3`,
  );
} finally {
  await db.destroy();
}
