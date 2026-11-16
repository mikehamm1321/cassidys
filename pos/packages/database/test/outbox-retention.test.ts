import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely';
import type { Clock } from '@cassidys/domain';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, poolOf, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import type { Database } from '../src/schema';
import { OutboxQueue } from '../src/outbox/queue';
import {
  FINISHED_ORDER_STATUSES,
  outboxRetentionCutoff,
  outboxRowDeletable,
  pruneOutbox,
} from '../src/outbox/retention';
import { OrderStore } from '../src/orders/store';
import { outboxCheck } from '../src/monitoring/checks';
import { businessDayFixture } from './helpers/business-day-fixture';

/**
 * Backlog 4 (quality review 2026-11-15): outbox retention. Off unless OUTBOX_RETENTION_DAYS is
 * set; when on, only old published rows no reader needs are deleted, in bounded batches.
 */
const base = testDatabaseBaseUrl();
const DAY = 86_400_000;
const NOW = '2026-11-10T20:00:00.000Z';
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY);

describe.skipIf(!base)('outbox retention (backlog 4)', () => {
  let db: Db;
  let f: Awaited<ReturnType<typeof businessDayFixture>>;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_outbox_retention'),
      max: 4,
    });
    await resetAndMigrate(db);
    f = await businessDayFixture(db, NOW);
  });
  beforeEach(async () => {
    await db.deleteFrom('outbox_events').execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  interface Row {
    publishedAt?: Date | null;
    deadAt?: Date | null;
    createdAt?: Date;
    lockedAt?: Date | null;
    eventType?: string;
    payload?: unknown;
  }
  async function insert(row: Row): Promise<string> {
    const id = systemIdGen.next();
    const createdAt = row.createdAt ?? ago(400);
    await db
      .insertInto('outbox_events')
      .values({
        id,
        location_id: f.locationId,
        topic: `orders.${f.locationId}`,
        event_type: row.eventType ?? 'OrderUpdated',
        payload: JSON.stringify(row.payload ?? {}),
        created_at: createdAt,
        available_at: createdAt,
        attempts: 0,
        last_error: row.deadAt ? 'failed for good' : null,
        locked_by: row.lockedAt ? 'w' : null,
        locked_at: row.lockedAt ?? null,
        published_at: row.publishedAt === undefined ? createdAt : row.publishedAt,
        dead_at: row.deadAt ?? null,
      })
      .execute();
    return id;
  }
  const ids = async () =>
    new Set((await db.selectFrom('outbox_events').select('id').execute()).map((r) => r.id));
  const run = (days: number | undefined, extra: Partial<Parameters<typeof pruneOutbox>[1]> = {}) =>
    pruneOutbox(db, { clock: fakeClock(NOW), retentionDays: days, ...extra });

  it('is off by default: unset or 0 deletes nothing, and 1 to 6 days is refused', async () => {
    for (let i = 0; i < 5; i++) await insert({ createdAt: ago(3650) });
    const before = await ids();
    expect(await run(undefined)).toEqual({
      on: false,
      batches: 0,
      scanned: 0,
      deleted: 0,
      finished: true,
    });
    expect((await run(0)).on).toBe(false);
    expect(await ids()).toEqual(before);
    for (const days of [1, 6, 7.5, -7]) await expect(run(days)).rejects.toThrow(RangeError);
    expect(await ids()).toEqual(before);
    expect(outboxRetentionCutoff(new Date(NOW), 7)).toEqual(ago(7));
  });

  it('when on, deletes only published rows published and created before the cutoff', async () => {
    const oldPublished = await insert({ createdAt: ago(40), publishedAt: ago(40) });
    const veryOld = await insert({ createdAt: ago(3650), publishedAt: ago(3649) });
    const recent = await insert({ createdAt: ago(29), publishedAt: ago(29) });
    // Created long ago, published (after many retries) inside the window: kept.
    const latePublished = await insert({ createdAt: ago(40), publishedAt: ago(2) });
    const result = await run(30);
    expect(result).toMatchObject({ on: true, deleted: 2, scanned: 4, finished: true });
    const left = await ids();
    expect(left.has(oldPublished)).toBe(false);
    expect(left.has(veryOld)).toBe(false);
    expect(left).toEqual(new Set([recent, latePublished]));
  });

  it('keeps pending and dead rows of any age, claimed or not', async () => {
    const kept: string[] = [];
    for (const age of [0, 8, 31, 365, 3650]) {
      kept.push(await insert({ createdAt: ago(age), publishedAt: null }));
      kept.push(await insert({ createdAt: ago(age), publishedAt: null, lockedAt: ago(age) }));
      kept.push(await insert({ createdAt: ago(age), publishedAt: null, deadAt: ago(age) }));
      // The queue never marks a row both failed for good and published, but if one ever were
      // (a hand edit, a future change), "failed" wins: it is evidence and is kept.
      kept.push(await insert({ createdAt: ago(age), publishedAt: ago(age), deadAt: ago(age) }));
      kept.push(
        await insert({
          createdAt: ago(age),
          publishedAt: null,
          deadAt: ago(age),
          lockedAt: ago(age),
        }),
      );
    }
    const queue = new OutboxQueue(db);
    const statsBefore = await queue.stats();
    const check = await outboxCheck(db, fakeClock(NOW));
    expect((await run(7)).deleted).toBe(0);
    expect(await ids()).toEqual(new Set(kept));
    expect(await queue.stats()).toEqual(statsBefore);
    expect(await outboxCheck(db, fakeClock(NOW))).toEqual(check);
  });

  it("keeps an open order's old published jobs: its list line and reconcile are unchanged", async () => {
    // Accepted for later: the store queues its timed kitchen send (and paper jobs).
    const open = await f.order(1000, 'ACCEPTED', '2026-11-11T02:00:00.000Z');
    const finished = await f.order(1000, 'ACCEPTED', '2026-11-11T03:00:00.000Z');
    // Every row these orders made is now old and published, as after a long outage-free year.
    await db
      .updateTable('outbox_events')
      .set({ created_at: ago(90), available_at: ago(90), published_at: ago(90) })
      .execute();
    await f.complete(finished.id);
    await db
      .updateTable('outbox_events')
      .set({ created_at: ago(90), available_at: ago(90), published_at: ago(90) })
      .execute();
    const jobOf = (orderId: string) =>
      db
        .selectFrom('outbox_events')
        .select('id')
        .where('event_type', '=', 'order.fire_due')
        .where(sql<string>`payload->>'orderId'`, '=', orderId)
        .execute();
    expect(await jobOf(open.id)).toHaveLength(1);
    expect(await jobOf(finished.id)).toHaveLength(1);

    const orders = new OrderStore(db, f.clock, systemIdGen);
    const listBefore = await orders.list(f.locationId);
    expect(listBefore.find((o) => o.id === open.id)?.scheduledFireAt).not.toBeNull();
    const result = await run(30);
    expect(result.deleted).toBeGreaterThan(0);
    expect(await jobOf(open.id)).toHaveLength(1);
    // The finished order's job is no longer read by anyone: gone.
    expect(await jobOf(finished.id)).toHaveLength(0);
    expect(await orders.list(f.locationId)).toEqual(listBefore);
    // Nothing missing, so the hub's start-up reconcile queues no second kitchen send.
    expect(await orders.reconcileScheduled(f.locationId)).toBe(0);
  });

  it('works in bounded batches, each its own statement', async () => {
    for (let i = 0; i < 25; i++) await insert({ createdAt: ago(60) });
    const batches: { scanned: number; deleted: number }[] = [];
    const result = await run(30, { batchSize: 10, onBatch: (b) => batches.push(b) });
    expect(result).toMatchObject({ batches: 3, scanned: 25, deleted: 25, finished: true });
    expect(batches.map((b) => b.scanned)).toEqual([10, 10, 5]);
    expect(batches.every((b) => b.deleted <= 10)).toBe(true);
    expect(await ids()).toEqual(new Set());
  });

  it('running twice is harmless', async () => {
    for (let i = 0; i < 6; i++) await insert({ createdAt: ago(60) });
    const keep = await insert({ createdAt: ago(1) });
    expect((await run(30)).deleted).toBe(6);
    expect(await run(30)).toMatchObject({ deleted: 0, scanned: 1, finished: true });
    expect(await ids()).toEqual(new Set([keep]));
  });

  it('stops starting batches when its time budget runs out, and the next run carries on', async () => {
    for (let i = 0; i < 25; i++) await insert({ createdAt: ago(60) });
    // Every reading of this clock is 4 s after the one before.
    const slow = fakeClock(NOW);
    const clock: Clock = {
      now: () => {
        const d = slow.now();
        slow.advance(4000);
        return d;
      },
      nowMs: () => slow.nowMs(),
      nowIso: () => slow.nowIso(),
    };
    const first = await pruneOutbox(db, {
      clock,
      retentionDays: 30,
      batchSize: 10,
      budgetMs: 5000,
    });
    expect(first).toMatchObject({ on: true, batches: 1, deleted: 10, finished: false });
    expect((await ids()).size).toBe(15);
    expect(await run(30, { batchSize: 10 })).toMatchObject({ deleted: 15, finished: true });
  });

  it('counts pending, dead and claimed rows through their partial indexes only', async () => {
    await insert({ publishedAt: null });
    await insert({ publishedAt: null, lockedAt: ago(0) });
    await insert({ publishedAt: null, deadAt: ago(0), lockedAt: ago(0) });
    await insert({ publishedAt: null, deadAt: ago(1) });
    for (let i = 0; i < 5; i++) await insert({});
    const captured: CompiledQuery[] = [];
    const logged = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: poolOf(db)! }),
      log: (event) => {
        if (event.level === 'query') captured.push(event.query);
      },
    });
    // Same meaning as before: pending excludes dead; locked is claimed and unpublished.
    expect(await new OutboxQueue(logged).stats()).toEqual({
      pending: 2,
      dead: 2,
      locked: 2,
    });
    expect(captured).toHaveLength(1);
    const query = captured[0]!;
    const plan = await db.transaction().execute(async (trx) => {
      await sql`SET LOCAL enable_seqscan = off`.execute(trx);
      const rows = await trx.executeQuery<{ 'QUERY PLAN': string }>(
        CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters]),
      );
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('outbox_events_pending_idx');
    expect(plan).toContain('outbox_events_dead_idx');
    expect(plan).not.toMatch(/Seq Scan on outbox_events/);
  });

  describe('random tables', () => {
    /** Seeded, so a failure names the case that fails and replays it. */
    function prng(seed: number) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    it('every deleted row satisfies the rule, every row it allows goes, and no reader changes', async () => {
      const orders = new OrderStore(db, f.clock, systemIdGen);
      const openScheduled = await f.order(1000, 'ACCEPTED', '2026-11-12T02:00:00.000Z');
      const openReady = await f.order(1000, 'READY');
      const done = await f.order(1000, 'ACCEPTED', '2026-11-12T03:00:00.000Z');
      await f.complete(done.id);
      const orderIds = [
        openScheduled.id,
        openScheduled.id.toUpperCase(),
        openReady.id,
        done.id,
        systemIdGen.next(),
        'not-an-order',
        null,
      ];
      const types = [
        'order.fire_due',
        'order.paper_due',
        'order.advance_due',
        'OrderUpdated',
        'customer.message',
        'business-day.closed',
      ];
      const queue = new OutboxQueue(db);
      for (let seed = 1; seed <= 12; seed++) {
        const rand = prng(seed);
        const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
        await db.deleteFrom('outbox_events').execute();
        const n = 20 + Math.floor(rand() * 40);
        for (let i = 0; i < n; i++) {
          const age = pick([0, 3, 6, 7, 8, 29, 31, 90, 3650]);
          const state = pick(['pending', 'published', 'published', 'published', 'dead', 'locked']);
          const orderId = pick(orderIds);
          const eventType = pick(types);
          await insert({
            createdAt: ago(age),
            publishedAt: state === 'published' ? ago(Math.max(0, age - pick([0, 1, 5]))) : null,
            deadAt: state === 'dead' ? ago(age) : null,
            lockedAt: state === 'locked' ? ago(age) : null,
            eventType,
            payload:
              orderId === null
                ? { other: 1 }
                : eventType === 'order.fire_due'
                  ? {
                      orderId,
                      expectedRevision: pick([1, 2, 99]),
                      scheduledAt: '2026-11-12T02:00:00.000Z',
                      fireAt: '2026-11-12T01:45:00.000Z',
                    }
                  : { orderId },
          });
        }
        // Whatever reconcile would add, it adds now; after the run it must add nothing.
        await orders.reconcileScheduled(f.locationId);
        const rows = await db
          .selectFrom('outbox_events')
          .select([
            'id',
            'published_at',
            'dead_at',
            'created_at',
            'event_type',
            sql<string | null>`payload->>'orderId'`.as('order_id'),
          ])
          .execute();
        const open = new Set(
          (
            await db
              .selectFrom('orders')
              .select('id')
              .where('fulfillment_status', 'not in', FINISHED_ORDER_STATUSES)
              .execute()
          ).map((o) => o.id.toLowerCase()),
        );
        const days = pick([7, 30, 90]);
        const cutoff = outboxRetentionCutoff(new Date(NOW), days)!;
        const allowed = new Set(
          rows
            .filter((r) =>
              outboxRowDeletable(
                {
                  publishedAt: r.published_at,
                  deadAt: r.dead_at,
                  createdAt: r.created_at,
                  eventType: r.event_type,
                  orderId: r.order_id,
                },
                { cutoff, openOrderIds: open },
              ),
            )
            .map((r) => r.id),
        );
        const readers = async () => ({
          list: await orders.list(f.locationId),
          stats: await queue.stats(),
          check: await outboxCheck(db, fakeClock(NOW)),
          unpublished: await db
            .selectFrom('outbox_events')
            .selectAll()
            .where('published_at', 'is', null)
            .orderBy('id')
            .execute(),
        });
        const before = await readers();
        const beforeIds = await ids();
        const result = await run(days, { batchSize: 1 + Math.floor(rand() * 15) });
        const afterIds = await ids();
        const deleted = [...beforeIds].filter((id) => !afterIds.has(id));
        expect({ seed, deleted: new Set(deleted) }).toEqual({ seed, deleted: allowed });
        expect(result.deleted).toBe(deleted.length);
        expect({ seed, readers: await readers() }).toEqual({ seed, readers: before });
        expect({ seed, added: await orders.reconcileScheduled(f.locationId) }).toEqual({
          seed,
          added: 0,
        });
      }
    });
  });
});
