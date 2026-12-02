import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, poolOf, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import type { Database } from '../src/schema';
import { KitchenStore } from '../src/production/kitchen';
import { OrderStore } from '../src/orders/store';
import { outboxCheck } from '../src/monitoring/checks';
import { businessDayFixture } from './helpers/business-day-fixture';

/**
 * Migration 2026111501: each new index serves the query it was added for. The queries are the
 * stores' own (captured from the query log), so a change to a query's shape that stops it
 * matching its index fails here. Scans of the whole table are switched off for the check so
 * the answer does not depend on how few rows a test database has.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('quality indexes (2026111501)', () => {
  let db: Db;
  let logged: Db;
  const captured: CompiledQuery[] = [];
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_quality_idx'),
      max: 2,
    });
    await resetAndMigrate(db);
    // Same pool, with a query log. Never destroyed on its own: `db` owns the pool.
    logged = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: poolOf(db)! }),
      log: (event) => {
        if (event.level === 'query') captured.push(event.query);
      },
    });
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function plan(query: CompiledQuery): Promise<string> {
    return db.transaction().execute(async (trx) => {
      await sql`SET LOCAL enable_seqscan = off`.execute(trx);
      const rows = await trx.executeQuery<{ 'QUERY PLAN': string }>(
        CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters]),
      );
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
  }
  const capture = async (work: () => Promise<unknown>, match: (q: CompiledQuery) => boolean) => {
    captured.length = 0;
    await work();
    const found = captured.filter(match);
    expect(found.length).toBeGreaterThan(0);
    return found;
  };

  it('the migration created the three indexes', async () => {
    const rows = await sql<{ indexname: string }>`
      SELECT indexname FROM pg_indexes
      WHERE indexname IN ('production_tickets_recent_idx', 'outbox_events_order_job_idx',
                          'outbox_events_dead_idx')
      ORDER BY indexname`.execute(db);
    expect(rows.rows.map((r) => r.indexname)).toEqual([
      'outbox_events_dead_idx',
      'outbox_events_order_job_idx',
      'production_tickets_recent_idx',
    ]);
  });

  it('the kitchen screen finds recent tickets through production_tickets_recent_idx', async () => {
    const f = await businessDayFixture(db);
    const station = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: f.locationId,
        name: 'Synthetic make',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
        sort: 1,
      })
      .execute();
    const kitchen = new KitchenStore(logged, f.clock, systemIdGen);
    const [query] = await capture(
      () => kitchen.queue(f.locationId, station),
      (q) => q.sql.includes('distinct on'),
    );
    expect(await plan(query!)).toContain('production_tickets_recent_idx');
  });

  it("the open-orders list finds each order's jobs through outbox_events_order_job_idx", async () => {
    const f = await businessDayFixture(db);
    await f.order(1000, 'ACCEPTED', '2026-11-11T02:00:00.000Z');
    const orders = new OrderStore(logged, f.clock, systemIdGen);
    const queries = await capture(
      () => orders.list(f.locationId),
      (q) => q.sql.includes('from "outbox_events"'),
    );
    // The failed-paper lookup and the timed-send lookup.
    expect(queries).toHaveLength(2);
    for (const query of queries) expect(await plan(query)).toContain('outbox_events_order_job_idx');
  });

  it('the monitor counts dead jobs through outbox_events_dead_idx', async () => {
    const f = await businessDayFixture(db);
    const [query] = await capture(
      () => outboxCheck(logged, f.clock),
      (q) => q.sql.includes('"dead_at" >'),
    );
    expect(await plan(query!)).toContain('outbox_events_dead_idx');
  });
});
