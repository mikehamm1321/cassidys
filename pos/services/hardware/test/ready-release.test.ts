import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, resetAndMigrate, PrintJobStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import type { TicketDocument } from '@cassidys/printing';
import {
  PrintSpooler,
  PrinterStateCache,
  createHardwareSender,
  createReadyRelease,
  type PrinterHealth,
} from '../src/index';

/**
 * R-104 (measured on the shop's A11 Prime, 2026-11-23): READY at 8:25:02 PM, tickets out at
 * 8:25:45 PM. When the health task sees a printer come back, the tickets it refused before
 * writing a byte go on the next turn instead of after the rest of their pause.
 */
describe('ready release: one "make due" per not-ready -> ready change', () => {
  const recorder = () => {
    const calls: string[] = [];
    const seen = createReadyRelease((printerId) => {
      calls.push(printerId);
      return Promise.resolve(1);
    });
    return { calls, seen };
  };
  it('fires when a printer goes from a state it cannot print in to one it can', async () => {
    const { calls, seen } = recorder();
    expect(await seen('p', 'PAPER_OUT')).toBe(0);
    expect(await seen('p', 'READY')).toBe(1);
    expect(calls).toEqual(['p']);
    for (const [from, to] of [
      ['COVER_OPEN', 'PAPER_LOW'],
      ['UNKNOWN', 'READY'],
      ['OFFLINE', 'QUEUE_READY'],
      ['ERROR', 'READY'],
    ] as const) {
      const r = recorder();
      await r.seen('p', from);
      await r.seen('p', to);
      expect(r.calls).toEqual(['p']);
    }
  });
  it('does nothing while the printer stays ready or stays not ready', async () => {
    const { calls, seen } = recorder();
    for (const state of ['PAPER_OUT', 'PAPER_OUT', 'UNKNOWN', 'COVER_OPEN', 'OFFLINE'] as const)
      await seen('p', state);
    expect(calls).toEqual([]);
    await seen('p', 'READY');
    for (const state of ['READY', 'PAPER_LOW', 'QUEUE_READY', 'READY'] as const)
      await seen('p', state);
    expect(calls).toEqual(['p']);
  });
  it('the first reading after a start is no change: nothing to compare with', async () => {
    const { calls, seen } = recorder();
    await seen('p', 'READY');
    await seen('p', 'READY');
    expect(calls).toEqual([]);
  });
  it('a flapping printer gets one "make due" per return and no more', async () => {
    const { calls, seen } = recorder();
    const states: PrinterHealth[] = ['READY', 'PAPER_OUT', 'READY', 'READY', 'COVER_OPEN'];
    for (const state of [...states, 'READY', 'PAPER_OUT', 'PAPER_OUT', 'READY'] as const)
      await seen('p', state);
    expect(calls).toEqual(['p', 'p', 'p']);
  });
  it('a skipped reading (sending, or backing off) is not a reading', async () => {
    const { calls, seen } = recorder();
    await seen('p', 'PAPER_OUT');
    await seen('p', undefined);
    await seen('p', 'READY');
    await seen('p', undefined);
    await seen('p', 'READY');
    expect(calls).toEqual(['p']);
  });
  it('each printer is followed on its own', async () => {
    const { calls, seen } = recorder();
    await seen('a', 'PAPER_OUT');
    await seen('b', 'READY');
    await seen('b', 'PAPER_OUT');
    await seen('a', 'READY');
    expect(calls).toEqual(['a']);
  });
  it('a release that failed is tried again on the next ready reading, then not again', async () => {
    let fail = true;
    const calls: string[] = [];
    const seen = createReadyRelease((printerId) => {
      calls.push(printerId);
      return fail ? Promise.reject(new Error('database down')) : Promise.resolve(2);
    });
    await seen('p', 'PAPER_OUT');
    await expect(seen('p', 'READY')).rejects.toThrow(/database down/);
    fail = false;
    expect(await seen('p', 'READY')).toBe(2);
    expect(await seen('p', 'READY')).toBe(0);
    expect(calls).toEqual(['p', 'p']);
  });
});

const base = testDatabaseBaseUrl();
if (!base) console.warn('[hardware] no TEST_DATABASE_URL: ready release tests skipped');
const doc = (text: string): TicketDocument => ({
  version: 1,
  columns: 48,
  lines: [{ text, bold: true, invert: false, scale: 1, align: 'left' }],
  feedLines: 4,
  cut: 'partial',
});
describe.skipIf(!base)('ready release with the real queue: paper change, then print once', () => {
  let db: Db, store: PrintJobStore;
  const locationId = systemIdGen.next(),
    kitchen = systemIdGen.next(),
    counter = systemIdGen.next();
  const clock = fakeClock('2026-11-23T20:24:00Z');
  let health: PrinterHealth = 'PAPER_OUT';
  let sent: { printerId: string; jobId: string }[] = [];
  let hold: Promise<void> | undefined;
  let states: PrinterStateCache, worker: PrintSpooler, seen: ReturnType<typeof createReadyRelease>;
  /** One turn of the service's health task for one printer (main.ts). */
  const healthTurn = async (printerId: string) => {
    const printer = await db
      .selectFrom('printers')
      .selectAll()
      .where('id', '=', printerId)
      .executeTakeFirstOrThrow();
    return seen(printerId, await states.poll(printer));
  };
  const enqueue = (printerId: string, text: string) => {
    const id = systemIdGen.next();
    clock.advance(1);
    return store
      .enqueue({ id, locationId, printerId, key: `k-${id}`, document: doc(text), now: clock.now() })
      .then(() => id);
  };
  const row = (id: string) =>
    db.selectFrom('print_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  /** Refusals until the pause is the longest (60 s), as in the measured case. */
  const refuseUntilLongPause = async (id: string) => {
    for (;;) {
      expect(await worker.runOnce()).toBe(true);
      const after = await row(id);
      expect(after.status).toBe('QUEUED');
      const gap = after.available_at.getTime() - clock.nowMs();
      if (gap >= 60_000) return after;
      clock.advance(gap);
    }
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware_ready'),
      max: 4,
    });
    await resetAndMigrate(db);
    store = new PrintJobStore(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'hardware-ready',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    for (const id of [kitchen, counter])
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: locationId,
          name: id,
          transport: 'TCP',
          profile: 'escpos',
          host: '127.0.0.1',
          port: 9100,
          queue_name: null,
          enabled: true,
          // The shop's A11 Prime: asked for paper and cover before each send.
          settings: JSON.stringify({ statusCheck: true }),
        })
        .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('print_jobs').execute();
    health = 'PAPER_OUT';
    sent = [];
    hold = undefined;
    clock.advance(60_000);
    // As main.ts wires them: one state cache for the health task and the send path.
    states = new PrinterStateCache({ clock, probe: () => Promise.resolve(health) });
    const send = createHardwareSender({
      escposStatusIds: new Set(),
      states,
      tcp: async (printer, _bytes, jobId) => {
        sent.push({ printerId: printer.id, jobId });
        await hold;
      },
    });
    worker = new PrintSpooler({ store, clock, locationId, workerId: 'w', send });
    seen = createReadyRelease((printerId) =>
      store.releaseRefusedHolds(locationId, printerId, clock.now()),
    );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('held tickets print on the next turn after the paper change, oldest first, each once', async () => {
    const first = await enqueue(kitchen, 'FIRST');
    const second = await enqueue(kitchen, 'SECOND');
    expect(await healthTurn(kitchen)).toBe(0);
    const held = await refuseUntilLongPause(first);
    expect(held.last_error).toBe('PRINTER_PAPER_OUT');
    expect(sent).toEqual([]);
    // Paper in: the health task sees it within 10 s; the ticket would wait ~60 s.
    clock.advance(8_000);
    health = 'READY';
    expect(await worker.runOnce()).toBe(false);
    expect(await healthTurn(kitchen)).toBe(1);
    expect(await row(first)).toEqual({ ...held, available_at: clock.now() });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect(sent).toEqual([
      { printerId: kitchen, jobId: first },
      { printerId: kitchen, jobId: second },
    ]);
    expect(await row(first)).toMatchObject({ status: 'SENT', attempts: held.attempts + 1 });
    expect(await row(second)).toMatchObject({ status: 'SENT', attempts: 1 });
    // Staying ready: no more releases, nothing sent again.
    expect(await healthTurn(kitchen)).toBe(0);
    clock.advance(120_000);
    expect(await worker.runOnce()).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it('another printer`s held ticket keeps its pause', async () => {
    const own = await enqueue(kitchen, 'KITCHEN');
    const other = await enqueue(counter, 'COUNTER');
    await healthTurn(kitchen);
    await healthTurn(counter);
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    const otherHeld = await row(other);
    expect(otherHeld.status).toBe('QUEUED');
    expect(otherHeld.available_at.getTime()).toBeGreaterThan(clock.nowMs());
    health = 'READY';
    // Only the kitchen printer's reading comes in this turn.
    expect(await healthTurn(kitchen)).toBe(1);
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect(sent).toEqual([{ printerId: kitchen, jobId: own }]);
    expect(await row(other)).toEqual(otherHeld);
  });

  it('a ticket being sent at that moment is left alone, and the health task skips that printer', async () => {
    const first = await enqueue(kitchen, 'FIRST');
    await healthTurn(kitchen);
    expect(await worker.runOnce()).toBe(true);
    health = 'READY';
    expect(await healthTurn(kitchen)).toBe(1);
    let release: () => void = () => undefined;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sending = worker.runOnce();
    // Wait until the bytes are on their way.
    while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const during = await row(first);
    expect(during.status).toBe('SENDING');
    // A not-ready then ready reading while it is sending: the cache skips the busy printer.
    health = 'PAPER_OUT';
    expect(await healthTurn(kitchen)).toBe(0);
    // Even a direct release does not touch it.
    expect(await store.releaseRefusedHolds(locationId, kitchen, clock.now())).toBe(0);
    expect(await row(first)).toEqual(during);
    release();
    expect(await sending).toBe(true);
    expect(await row(first)).toMatchObject({ status: 'SENT' });
    expect(sent).toHaveLength(1);
  });

  it('a printer that fails again right after it came back backs off as before', async () => {
    const id = await enqueue(kitchen, 'TICKET');
    await healthTurn(kitchen);
    const held = await refuseUntilLongPause(id);
    health = 'READY';
    expect(await healthTurn(kitchen)).toBe(1);
    // Gone again before the ticket left: refused before writing, longest pause, as today.
    health = 'COVER_OPEN';
    clock.advance(16_000);
    expect(await worker.runOnce()).toBe(true);
    const after = await row(id);
    expect(after).toMatchObject({ status: 'QUEUED', attempts: held.attempts + 1 });
    expect(after.available_at).toEqual(new Date(clock.nowMs() + 60_000));
    expect(sent).toEqual([]);
    // Still not ready on the next turns: nothing is made due, the worker waits.
    expect(await healthTurn(kitchen)).toBe(0);
    expect(await healthTurn(kitchen)).toBe(0);
    expect(await worker.runOnce()).toBe(false);
  });
});
