import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { PrinterHealthStore } from '../src/production/health';
import { PrintJobStore } from '../src/production/print-jobs';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('durable printer health and alerts', () => {
  let db: Db, store: PrinterHealthStore;
  const clock = fakeClock('2030-01-01T10:00:00Z'),
    loc = systemIdGen.next(),
    printer = systemIdGen.next();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_printer_health'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'health',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: loc,
        name: 'Kitchen fake',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    store = new PrinterHealthStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  // Risk R-17: a live hub with no kitchen station on cannot send food; say so up front.
  it('reports no kitchen station turned on, on a live hub only', async () => {
    const live = await store.summary(loc, { requireKitchenStation: true });
    expect(live).toMatchObject({ state: 'down', attention: 1 });
    expect(live.message).toMatch(/^No kitchen station is turned on/);
    expect((await store.summary(loc)).message).not.toMatch(/kitchen station/);
  });
  it('distinguishes unobserved, paper-out, recovery and stale readings', async () => {
    expect(await store.summary(loc)).toMatchObject({ state: 'unknown', queued: 0, attention: 0 });
    await store.record(loc, printer, 'PAPER_OUT', clock.now());
    expect(await store.summary(loc)).toMatchObject({
      state: 'down',
      message: 'Kitchen fake: Out of paper or cover open',
    });
    clock.advanceMinutes(1);
    await store.record(loc, printer, 'READY', clock.now());
    expect((await store.summary(loc)).state).toBe('ok');
    await store.record(loc, printer, 'PAPER_OUT', new Date(clock.now().getTime() - 1000));
    expect((await store.summary(loc)).state).toBe('ok');
    clock.advanceMinutes(2);
    const stale = await store.summary(loc);
    expect(stale.state).toBe('unknown');
    expect(stale.printers[0]?.health).toBe('STALE');
  });
  it('never treats Windows queue readiness or an unknown device reply as physical readiness', async () => {
    for (const state of ['QUEUE_READY', 'UNKNOWN'] as const) {
      clock.advanceMinutes(1);
      await store.record(loc, printer, state, clock.now());
      expect((await store.summary(loc)).state).toBe('unknown');
    }
    clock.advanceMinutes(1);
    await store.record(loc, printer, 'PAPER_LOW', clock.now());
    expect((await store.summary(loc)).state).toBe('degraded');
    await expect(store.record(systemIdGen.next(), printer, 'READY', clock.now())).rejects.toThrow();
  });
  it('keeps uncertain jobs visible after device recovery and alerts on repeated safe retries', async () => {
    clock.advanceMinutes(1);
    await store.record(loc, printer, 'READY', clock.now());
    const id = await new PrintJobStore(db).enqueue({
      id: systemIdGen.next(),
      locationId: loc,
      printerId: printer,
      key: 'fault-test',
      document: { version: 1, columns: 48, lines: [], feedLines: 4, cut: 'partial' },
      now: clock.now(),
    });
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printer).execute();
    expect(await store.summary(loc)).toMatchObject({
      state: 'down',
      queued: 1,
      attention: 1,
      message: '1 print job waiting on disabled printers; ask a manager to check routing',
    });
    await db.updateTable('printers').set({ enabled: true }).where('id', '=', printer).execute();
    await db
      .updateTable('print_jobs')
      .set({ attempts: 2, last_error: 'BEFORE_WRITE' })
      .where('id', '=', id)
      .execute();
    expect(await store.summary(loc)).toMatchObject({ state: 'degraded', queued: 1, attention: 1 });
    await db.updateTable('print_jobs').set({ status: 'UNKNOWN' }).where('id', '=', id).execute();
    expect(await store.summary(loc)).toMatchObject({ state: 'down', attention: 1 });
    expect((await store.summary(loc)).message).toContain('uncertain');
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printer).execute();
    expect((await store.summary(loc)).state).toBe('down'); // Disabling hardware cannot hide a lost ticket.
    expect(
      (
        await db
          .selectFrom('print_jobs')
          .select('status')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('UNKNOWN');
  });
  // A8-03: a hung print service makes every reading stale, and jobs that cannot reach their
  // printer stay queued. Tickets waiting is the signal, not the grey light.
  describe('tickets waiting to print', () => {
    const action =
      'Check the printer and its paper; if every printer is waiting, restart the printing service.';
    async function shop(slug: string) {
      const location = systemIdGen.next(),
        printerId = systemIdGen.next();
      await db
        .insertInto('locations')
        .values({
          id: location,
          slug,
          name: slug,
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
      await db
        .insertInto('printers')
        .values({
          id: printerId,
          location_id: location,
          name: 'Make line',
          profile: 'escpos',
          transport: 'TCP',
          host: '127.0.0.1',
          enabled: true,
        })
        .execute();
      const job = () =>
        new PrintJobStore(db).enqueue({
          id: systemIdGen.next(),
          locationId: location,
          printerId,
          key: systemIdGen.next(),
          document: { version: 1, columns: 48, lines: [], feedLines: 4, cut: 'partial' },
          now: clock.now(),
        });
      return { location, printerId, job };
    }

    it('warns after 30 seconds, is down after 2 minutes, and counts a retry backoff from creation', async () => {
      const s = await shop('waiting');
      await store.record(s.location, s.printerId, 'READY', clock.now());
      const id = await s.job();
      expect(await store.summary(s.location)).toMatchObject({ state: 'ok', attention: 0 });
      clock.advanceSeconds(31);
      await store.record(s.location, s.printerId, 'READY', clock.now());
      const warn = await store.summary(s.location);
      expect(warn).toMatchObject({ state: 'degraded', queued: 1, attention: 1 });
      expect(warn.message).toBe(
        `1 ticket waiting to print, the oldest for less than 1 minute. ${action}`,
      );
      // The printer could not be reached: the job waits for its retry, still unresolved.
      await db
        .updateTable('print_jobs')
        .set({
          attempts: 1,
          last_error: 'BEFORE_WRITE',
          available_at: new Date(clock.now().getTime() + 60_000),
        })
        .where('id', '=', id)
        .execute();
      await s.job();
      clock.advanceSeconds(90); // first job 121 s old, second 90 s
      await store.record(s.location, s.printerId, 'READY', clock.now());
      const down = await store.summary(s.location);
      expect(down).toMatchObject({ state: 'down', queued: 2, attention: 2 });
      expect(down.message).toBe(`2 tickets waiting to print, the oldest for 2 minutes. ${action}`);
      await db
        .updateTable('print_jobs')
        .set({ status: 'SENT', sent_at: clock.now() })
        .where('location_id', '=', s.location)
        .execute();
      expect(await store.summary(s.location)).toMatchObject({ state: 'ok', attention: 0 });
    });

    it('is down when readings stop while a ticket waits, and stays grey with nothing waiting', async () => {
      const s = await shop('silent');
      await store.record(s.location, s.printerId, 'READY', clock.now());
      clock.advanceSeconds(61);
      // The print service stopped: stale readings, nothing to print, grey as before.
      expect((await store.summary(s.location)).state).toBe('unknown');
      await s.job();
      clock.advanceSeconds(31);
      const down = await store.summary(s.location);
      expect(down.state).toBe('down');
      expect(down.printers[0]?.health).toBe('STALE');
      expect(down.message).toBe(
        `1 ticket waiting to print, the oldest for less than 1 minute, and the printers have stopped reporting. ${action}`,
      );
    });

    it('lists a printer fault first and the wait after it', async () => {
      const s = await shop('fault');
      await s.job();
      clock.advanceSeconds(45);
      await store.record(s.location, s.printerId, 'PAPER_OUT', clock.now());
      const summary = await store.summary(s.location);
      expect(summary.state).toBe('down');
      expect(summary.message).toBe(
        `Make line: Out of paper or cover open. Also: 1 ticket waiting to print, the oldest for less than 1 minute. ${action}`,
      );
    });
  });
});
