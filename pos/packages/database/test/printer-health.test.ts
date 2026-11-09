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
      message: 'Kitchen fake: Out of paper',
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
      message: '1 print jobs waiting on disabled printers; ask a manager to check routing',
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
});
