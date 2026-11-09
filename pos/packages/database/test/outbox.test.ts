import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
  type FakeClock,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OutboxQueue } from '../src/outbox/queue';
import { OutboxWorker } from '../src/outbox/worker';
import { HubLease } from '../src/outbox/lease';
import type { OutboxEvent } from '../src/outbox/queue';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping outbox integration tests');
}

describe.skipIf(baseUrl === undefined)('outbox queue + worker (M1-T10)', () => {
  let db: Db;
  let queue: OutboxQueue;
  let clock: FakeClock;
  const locationId = systemIdGen.next();

  const enqueue = async (
    topic = 'orders.loc_test',
    eventType = 'OrderSubmitted',
  ): Promise<string> => {
    const id = systemIdGen.next();
    await OutboxQueue.enqueue(db, {
      id,
      locationId,
      topic,
      eventType,
      payload: { id },
      availableAt: clock.now(),
    });
    return id;
  };
  const enqueueMany = async (n: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = systemIdGen.next();
      await OutboxQueue.enqueue(db, {
        id,
        locationId,
        topic: 'orders.loc_test',
        eventType: 'E',
        payload: { i },
        availableAt: clock.now(),
      });
      ids.push(id);
    }
    return ids;
  };
  const worker = (id: string, handler: (e: OutboxEvent) => Promise<void> | void, extra = {}) =>
    new OutboxWorker({
      queue,
      clock,
      workerId: id,
      lockTimeoutMs: 30_000,
      backoff: { baseMs: 1000, maxMs: 8000 },
      onError: () => undefined,
      ...extra,
    }).register('*', handler);

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_database_outbox');
    db = createDb({ connectionString: url, max: 6, applicationName: 'cassidys-outbox-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'outbox',
        name: 'Outbox Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('outbox_events').execute();
    queue = new OutboxQueue(db);
    clock = fakeClock('2026-11-07T19:00:00.000Z');
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('enqueue is transactional with the business write', async () => {
    await expect(
      db.transaction().execute(async (trx) => {
        await OutboxQueue.enqueue(trx, {
          id: systemIdGen.next(),
          locationId,
          topic: 'orders.loc_test',
          eventType: 'OrderSubmitted',
          payload: {},
        });
        throw new Error('business write failed after enqueue');
      }),
    ).rejects.toThrow(/business write failed/);
    expect((await queue.stats(clock.now())).pending).toBe(0);
  });

  it('delivers an event exactly once, and not again after a worker restart', async () => {
    const handled: string[] = [];
    await enqueueMany(3);
    const a = worker('A', (e) => {
      handled.push(e.id);
    });
    expect(await a.runOnce()).toBe(3);
    expect(await a.runOnce()).toBe(0);

    const b = worker('B', (e) => {
      handled.push(e.id);
    }); // "restarted" process
    expect(await b.runOnce()).toBe(0);
    expect(handled).toHaveLength(3);
    expect(new Set(handled).size).toBe(3);
    expect(await queue.stats(clock.now())).toEqual({ pending: 0, dead: 0, locked: 0 });
  });

  it('does not deliver scheduled work before the injected clock reaches its due time', async () => {
    const id = systemIdGen.next();
    await OutboxQueue.enqueue(db, {
      id,
      locationId,
      topic: 'orders.loc_test',
      eventType: 'Scheduled',
      payload: {},
      availableAt: new Date(clock.now().getTime() + 1000),
    });
    const handled: string[] = [];
    const w = worker('scheduled', (e) => {
      handled.push(e.id);
    });
    expect(await w.runOnce()).toBe(0);
    clock.advance(999);
    expect(await w.runOnce()).toBe(0);
    clock.advance(1);
    expect(await w.runOnce()).toBe(1);
    expect(handled).toEqual([id]);
  });

  it('re-delivers an event whose worker crashed mid-flight, after the lock times out', async () => {
    const [id] = await enqueueMany(1);
    // Worker C claims the row and dies before acking.
    const claimed = await queue.claimBatch({
      workerId: 'C',
      now: clock.now(),
      batchSize: 10,
      lockTimeoutMs: 30_000,
    });
    expect(claimed.map((e) => e.id)).toEqual([id]);

    const handled: string[] = [];
    const d = worker('D', (e) => {
      handled.push(e.id);
    });
    expect(await d.runOnce()).toBe(0); // still locked by C
    clock.advance(31_000);
    expect(await d.runOnce()).toBe(1);
    expect(handled).toEqual([id]);
  });

  it('retries with exponential backoff and records the error', async () => {
    const [id] = await enqueueMany(1);
    let calls = 0;
    const w = worker('E', () => {
      calls++;
      if (calls < 3) throw new Error(`boom ${calls}`);
    });
    expect(await w.runOnce()).toBe(1); // attempt 1 fails -> retry in 1s
    expect(await w.runOnce()).toBe(0); // not available yet
    clock.advance(1000);
    expect(await w.runOnce()).toBe(1); // attempt 2 fails -> retry in 2s
    clock.advance(1000);
    expect(await w.runOnce()).toBe(0);
    clock.advance(1000);
    expect(await w.runOnce()).toBe(1); // attempt 3 succeeds
    const row = await db
      .selectFrom('outbox_events')
      .select(['attempts', 'last_error', 'published_at', 'dead_at'])
      .where('id', '=', id ?? '')
      .executeTakeFirstOrThrow();
    expect(row.attempts).toBe(2);
    expect(row.last_error).toContain('boom 2');
    expect(row.published_at).not.toBeNull();
    expect(row.dead_at).toBeNull();
    expect(calls).toBe(3);
  });

  it('dead-letters after maxAttempts and stops retrying', async () => {
    const [id] = await enqueueMany(1);
    const outcomes: string[] = [];
    const w = new OutboxWorker({
      queue,
      clock,
      workerId: 'F',
      maxAttempts: 3,
      backoff: { baseMs: 1000, maxMs: 8000 },
      onError: ({ outcome }) => outcomes.push(outcome),
    }).register('*', () => {
      throw new Error('printer on fire');
    });
    for (let i = 0; i < 3; i++) {
      expect(await w.runOnce()).toBe(1);
      clock.advance(10_000);
    }
    expect(outcomes).toEqual(['retry', 'retry', 'dead']);
    expect(await w.runOnce()).toBe(0);
    const row = await db
      .selectFrom('outbox_events')
      .select(['attempts', 'dead_at', 'last_error'])
      .where('id', '=', id ?? '')
      .executeTakeFirstOrThrow();
    expect(row.attempts).toBe(3);
    expect(row.dead_at).not.toBeNull();
    expect(row.last_error).toContain('printer on fire');
    expect((await queue.stats(clock.now())).dead).toBe(1);
  });

  it('an event with no handler is retried, not lost', async () => {
    await enqueue('cloud.sync', 'Backup');
    const w = new OutboxWorker({ queue, clock, workerId: 'G', onError: () => undefined });
    expect(await w.runOnce()).toBe(1);
    const stats = await queue.stats(clock.now());
    expect(stats).toEqual({ pending: 1, dead: 0, locked: 0 });
  });

  it('two workers polling concurrently never process the same event twice', async () => {
    const ids = await enqueueMany(40);
    const seen = new Map<string, string[]>();
    const make = (name: string) =>
      worker(
        name,
        async (e) => {
          await new Promise((r) => setTimeout(r, 2));
          seen.set(e.id, [...(seen.get(e.id) ?? []), name]);
        },
        { batchSize: 7 },
      );
    const a = make('A');
    const b = make('B');
    let rounds = 0;
    while (seen.size < ids.length && rounds < 50) {
      await Promise.all([a.runOnce(), b.runOnce()]);
      rounds++;
    }
    expect(seen.size).toBe(40);
    for (const id of ids) expect(seen.get(id)).toHaveLength(1);
    const byWorker = [...seen.values()].flat();
    expect(byWorker.filter((w) => w === 'A').length).toBeGreaterThan(0);
    expect(byWorker.filter((w) => w === 'B').length).toBeGreaterThan(0);
  });

  it('start()/stop() run the polling loop and poke() wakes it immediately', async () => {
    const handled: string[] = [];
    const w = worker(
      'H',
      (e) => {
        handled.push(e.id);
      },
      { pollMs: 10_000 },
    );
    const loop = w.start();
    await enqueueMany(2);
    w.poke();
    await new Promise((r) => setTimeout(r, 200));
    expect(handled).toHaveLength(2);
    await w.stop();
    await loop;
  });

  // Risk R-09 (playbook MG-09): one hub process pumps at a time; the newest takes over.
  describe('hub lease (R-09)', () => {
    beforeEach(async () => {
      await db.deleteFrom('hub_leases').execute();
    });

    it('lets the newest process take over; the older one stops until the lease expires', async () => {
      const old = new HubLease(db, 'outbox-pump', 'old', clock, 30_000);
      const fresh = new HubLease(db, 'outbox-pump', 'new', clock, 30_000);
      await old.takeOver();
      expect(await old.holds()).toBe(true);
      await fresh.takeOver(); // a hub starting while a stale one still runs
      expect(await fresh.holds()).toBe(true);
      expect(await old.holds()).toBe(false);
      // The holder renews as it goes, so the old one stays out.
      clock.advance(20_000);
      expect(await fresh.holds()).toBe(true);
      clock.advance(20_000);
      expect(await old.holds()).toBe(false);
      // The new one dies (stops renewing): after the lease runs out the old one resumes.
      clock.advance(31_000);
      expect(await old.holds()).toBe(true);
      expect(await fresh.holds()).toBe(false);
    });

    it('a worker that does not hold the lease claims nothing', async () => {
      await enqueue();
      const seen: string[] = [];
      const lease = new HubLease(db, 'outbox-pump', 'stale', clock);
      await new HubLease(db, 'outbox-pump', 'live', clock).takeOver();
      const stale = worker('stale', (e) => void seen.push(e.id), { gate: () => lease.holds() });
      expect(await stale.runOnce()).toBe(0);
      expect(seen).toEqual([]);
      const live = new HubLease(db, 'outbox-pump', 'live', clock);
      const mine = worker('live', (e) => void seen.push(e.id), { gate: () => live.holds() });
      expect(await mine.runOnce()).toBe(1);
      expect(seen).toHaveLength(1);
    });
  });
});
