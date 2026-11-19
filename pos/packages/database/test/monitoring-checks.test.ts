import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, databaseChecks, OutboxQueue, resetAndMigrate, type Db } from '../src';
import { PrinterHealthStore } from '../src/production/health';
import { PrintJobStore } from '../src/production/print-jobs';

/** M10-T07: what the monitor reads from the hub database for the owner's phone. */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: monitoring check tests skipped');

describe.skipIf(!base)('monitoring checks against the hub database', () => {
  let db: Db;
  const loc = systemIdGen.next();
  const clock = fakeClock('2026-11-09T19:00:00Z');
  const checks = () => databaseChecks(db, clock, systemIdGen, { requireKitchenStation: true });
  const find = async (id: string) => (await checks()).find((c) => c.id === id);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_monitoring'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'monitor_shop',
        name: 'Watsonville',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('reports the kitchen alert the terminals show, as critical', async () => {
    // No kitchen station is on (R-01): orders cannot reach the kitchen.
    const off = await find(`kitchen:${loc}`);
    expect(off?.severity).toBe('critical');
    expect(off?.summary).toMatch(/^No kitchen station is turned on/);
    await db
      .insertInto('kitchen_stations')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        name: 'Make',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    // No printer has reported yet: grey on the terminals, not an alarm.
    expect((await find(`kitchen:${loc}`))?.severity).toBe('ok');
  });

  it('warns when updates wait two minutes, critical at ten, and reports ones that failed for good', async () => {
    expect((await find('outbox'))?.severity).toBe('ok');
    const id = systemIdGen.next();
    await OutboxQueue.enqueue(db, {
      id,
      locationId: loc,
      topic: `orders.${loc}`,
      eventType: 'OrderFired',
      payload: {},
      availableAt: clock.now(),
    });
    // A timed send for later is waiting on purpose: never counted as late.
    await OutboxQueue.enqueue(db, {
      id: systemIdGen.next(),
      locationId: loc,
      topic: `schedule.${loc}`,
      eventType: 'order.fire_due',
      payload: {},
      availableAt: new Date(clock.now().getTime() + 48 * 60 * 60_000), // after this test's clock
    });
    clock.advanceMinutes(1);
    expect((await find('outbox'))?.severity).toBe('ok');
    clock.advanceMinutes(2);
    const late = await find('outbox');
    expect(late?.severity).toBe('warning');
    expect(late?.summary).toMatch(
      /^1 update for terminals, kitchen screens or timed sends waiting 3 minutes/,
    );
    clock.advanceMinutes(8);
    expect((await find('outbox'))?.severity).toBe('critical');
    // A send scheduled for later is not late.
    await db
      .updateTable('outbox_events')
      .set({ available_at: new Date(clock.now().getTime() + 60_000) })
      .where('id', '=', id)
      .execute();
    expect((await find('outbox'))?.severity).toBe('ok');
    await db
      .updateTable('outbox_events')
      .set({ dead_at: clock.now(), last_error: 'gave up' })
      .where('id', '=', id)
      .execute();
    const failed = await find('outbox');
    expect(failed?.severity).toBe('warning');
    expect(failed?.summary).toMatch(/^1 update failed for good/);
    clock.advanceMinutes(25 * 60);
    expect((await find('outbox'))?.severity).toBe('ok');
  });

  // M10-T01: slow PIN guessing stays under each terminal's lockout; the owner is told when
  // wrong PINs (15) or lockouts (3) pile up in an hour across the shop.
  it('warns when wrong PINs or terminal lockouts pile up in an hour', async () => {
    const audit = (action: string, minutesAgo: number) =>
      db
        .insertInto('audit_logs')
        .values({
          id: systemIdGen.next(),
          location_id: loc,
          occurred_at: new Date(clock.now().getTime() - minutesAgo * 60_000),
          actor_employee_id: null,
          device_id: null,
          action,
          target_type: null,
          target_id: null,
          reason: null,
          details: '{}',
          request_id: null,
        })
        .execute();
    for (let i = 0; i < 20; i++) await audit('PIN_REJECTED', 90); // last shift's typos
    for (let i = 0; i < 14; i++) await audit('PIN_REJECTED', 10);
    expect((await find('pins'))?.severity).toBe('ok');
    await audit('PIN_REJECTED', 1);
    const guessing = await find('pins');
    expect(guessing?.severity).toBe('warning');
    expect(guessing?.summary).toMatch(/^15 wrong PINs and 0 terminal lockouts in the last hour/);
    clock.advanceMinutes(61);
    expect((await find('pins'))?.severity).toBe('ok');
    for (let i = 0; i < 2; i++) await audit('DEVICE_LOCKED', 5);
    expect((await find('pins'))?.severity).toBe('ok');
    await audit('DEVICE_LOCKED', 1);
    expect((await find('pins'))?.severity).toBe('warning');
  });

  // A8-03: a hung print service leaves readings grey and tickets queued; grey alone is not an
  // alarm, a ticket waiting behind it is.
  it('warns when a ticket waits 30 seconds and is critical when the print service stopped', async () => {
    const printerId = systemIdGen.next(),
      health = new PrinterHealthStore(db, clock, systemIdGen);
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: loc,
        name: 'Make line',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    await health.record(loc, printerId, 'READY', clock.now());
    const job = await new PrintJobStore(db).enqueue({
      id: systemIdGen.next(),
      locationId: loc,
      printerId,
      key: 'monitor-wait',
      document: { version: 1, columns: 48, lines: [], feedLines: 4, cut: 'partial' },
      now: clock.now(),
    });
    expect((await find(`kitchen:${loc}`))?.severity).toBe('ok');
    clock.advanceSeconds(40);
    await health.record(loc, printerId, 'READY', clock.now());
    const waiting = await find(`kitchen:${loc}`);
    expect(waiting?.severity).toBe('warning');
    expect(waiting?.summary).toMatch(/^1 ticket waiting to print/);
    clock.advanceSeconds(70); // no reading for 70 s: the print service stopped
    const stopped = await find(`kitchen:${loc}`);
    expect(stopped?.severity).toBe('critical');
    expect(stopped?.summary).toContain('restart the printing service');
    await db
      .updateTable('print_jobs')
      .set({ status: 'SENT', sent_at: clock.now() })
      .where('id', '=', job)
      .execute();
    // Stale readings with nothing waiting: grey on the terminals, not an alarm.
    expect((await find(`kitchen:${loc}`))?.severity).toBe('ok');
  });
});
