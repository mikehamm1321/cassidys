import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { SalesReportStore } from '../src/reports/sales';
import { ServiceReportStore } from '../src/reports/service';

/**
 * Wave 10: the service report. Orders, their lifecycle events and their delivery runs are
 * written straight into the tables, so each time is exact. Business date Monday 2026-11-09
 * in Watsonville (PST, UTC−8; 6 PM is 02:00Z on the 10th); the day runs to 4 AM. Every
 * expected figure is counted by hand in the comments; percentile_cont interpolates.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('service report (wave 10)', () => {
  let db: Db, store: ServiceReportStore, menuId: string;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next(),
    elsewhere = systemIdGen.next();
  const device = systemIdGen.next();
  const ana = systemIdGen.next(),
    ben = systemIdGen.next(),
    anaShift = systemIdGen.next(),
    benShift = systemIdGen.next();
  const day = '2026-11-09';
  const at = (hhmm: string, date = '2026-11-10') => new Date(`${date}T${hhmm}:00Z`);
  const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

  async function order(opts: {
    type: 'PICKUP' | 'DELIVERY' | 'DINE_IN';
    date?: string;
    status?: string;
    loc?: string;
    events: [string, Date][];
  }): Promise<string> {
    const id = systemIdGen.next();
    const loc = opts.loc ?? location;
    const first = opts.events[0]?.[1] ?? at('02:00');
    await db
      .insertInto('orders')
      .values({
        id,
        location_id: loc,
        display_number: null,
        business_date: opts.date ?? day,
        channel: 'COUNTER',
        fulfillment_type: opts.type,
        fulfillment_status: opts.status ?? 'COMPLETED',
        payment_status: 'PAID',
        customer_id: null,
        scheduled_at: null,
        promised_at: null,
        revision: 1,
        menu_version_id: menuId,
        subtotal_cents: 1000,
        discount_cents: 0,
        fee_cents: 0,
        tax_cents: 0,
        total_cents: 1000,
        created_device_id: device,
        created_employee_id: null,
        created_at: first,
        updated_at: first,
      })
      .execute();
    const events: [string, Date][] = [['OrderSubmitted', first], ...opts.events];
    await db
      .insertInto('order_events')
      .values(
        events.map(([type, when], i) => ({
          id: systemIdGen.next(),
          order_id: id,
          location_id: loc,
          revision: 1,
          seq: i + 1,
          type,
          payload: JSON.stringify({ type }),
          device_id: device,
          employee_id: null,
          occurred_at: when,
          recorded_at: when,
        })),
      )
      .execute();
    return id;
  }

  /** One trip: delivered (a time) or failed (null), driver back 5 minutes later. */
  async function trip(
    orderId: string,
    driver: { id: string; shift: string },
    departed: Date,
    delivered: Date | null,
    failedAt?: Date,
  ) {
    const runId = systemIdGen.next();
    const back = plus(delivered ?? failedAt ?? departed, 5);
    await sql`INSERT INTO delivery_runs(id,location_id,shift_id,employee_id,version,status,departed_at,returned_at)
      VALUES(${runId},${location},${driver.shift},${driver.id},2,'RETURNED',${departed},${back})`.execute(
      db,
    );
    await sql`INSERT INTO delivery_run_stops(location_id,run_id,order_id,position,delivered_at,active,failed_at,failure_reason)
      VALUES(${location},${runId},${orderId},1,${delivered},false,${failedAt ?? null},${failedAt ? 'No answer' : null})`.execute(
      db,
    );
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_service'),
    });
    await resetAndMigrate(db);
    for (const [id, slug] of [
      [location, 'service'],
      [elsewhere, 'service_other'],
    ] as const)
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings)
        VALUES(${id},${slug},${slug},'America/Los_Angeles','04:00','USD','{}'::jsonb)`.execute(db);
    await db
      .insertInto('devices')
      .values({
        id: device,
        location_id: location,
        kind: 'TERMINAL',
        name: 'POS',
        token_hash: device,
      })
      .execute();
    for (const [id, name] of [
      [ana, 'Ana'],
      [ben, 'Ben'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: name,
          role_id: 'DRIVER',
          pin_hash: 'fixture',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    for (const [shift, employee] of [
      [anaShift, ana],
      [benShift, ben],
    ] as const)
      await sql`INSERT INTO driver_shifts(id,location_id,employee_id,bank_cents,status,availability,version,opened_at,closed_at)
        VALUES(${shift},${location},${employee},0,'CLOSED','UNAVAILABLE',2,${at('01:00')},${at('06:00')})`.execute(
        db,
      );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    store = new ServiceReportStore(db);

    const fire = (t: Date, readyMin?: number, pickedMin?: number): [string, Date][] => [
      ['OrderFired', t],
      ...(readyMin === undefined ? [] : [['OrderReady', plus(t, readyMin)] as [string, Date]]),
      ...(pickedMin === undefined ? [] : [['OrderPickedUp', plus(t, pickedMin)] as [string, Date]]),
    ];
    // Pickup. P1 6:00 PM ready 10 picked 15; P2 6:10 PM ready 14 picked 20; P3 7:05 PM
    // ready 20, never marked picked up; P4 taken for later and not fired yet.
    await order({ type: 'PICKUP', events: fire(at('02:00'), 10, 15) });
    await order({ type: 'PICKUP', events: fire(at('02:10'), 14, 20) });
    await order({ type: 'PICKUP', status: 'READY', events: fire(at('03:05'), 20) });
    await order({ type: 'PICKUP', status: 'ACCEPTED', events: [] });
    // 12:30 AM Tuesday still belongs to Monday: ready 5, picked 6.
    await order({ type: 'PICKUP', events: fire(at('08:30'), 5, 6) });
    // Dine-in 7:10 PM ready 8.
    await order({ type: 'DINE_IN', events: fire(at('03:10'), 8) });

    // Delivery. D1 6:20 PM ready 12 (6:32), out 6:40, delivered 7:00 (Ana): wait 8, road 20,
    // door 40. D2 6:30 PM ready 15 (6:45), out 6:50, delivered 7:25 (Ben): 5, 35, 55 (late).
    const d1 = await order({ type: 'DELIVERY', events: fire(at('02:20'), 12) });
    await trip(d1, { id: ana, shift: anaShift }, at('02:40'), at('03:00'));
    const d2 = await order({ type: 'DELIVERY', events: fire(at('02:30'), 15) });
    await trip(d2, { id: ben, shift: benShift }, at('02:50'), at('03:25'));
    // D3 7:00 PM ready 10 (7:10), out 7:12, no answer 7:30; ready again 7:40, out 7:45,
    // delivered 8:00 (Ana): wait 5 (from the retry), road 15, door 60 (late).
    const d3 = await order({
      type: 'DELIVERY',
      events: [...fire(at('03:00'), 10), ['OrderDeliveryRetryAuthorized', at('03:40')]],
    });
    await trip(d3, { id: ana, shift: anaShift }, at('03:12'), null, at('03:30'));
    await trip(d3, { id: ana, shift: anaShift }, at('03:45'), at('04:00'));
    // D4 7:20 PM ready 10, still waiting for a driver.
    await order({ type: 'DELIVERY', status: 'READY', events: fire(at('03:20'), 10) });

    // Left out: cancelled after the kitchen made it; the day before; 4:30 AM Tuesday (the
    // next business day); another location's order.
    await order({ type: 'PICKUP', status: 'CANCELLED', events: fire(at('02:00'), 30) });
    await order({
      type: 'PICKUP',
      date: '2026-11-08',
      events: fire(at('02:00', '2026-11-09'), 40),
    });
    await order({ type: 'PICKUP', date: '2026-11-10', events: fire(at('12:30'), 40) });
    await order({ type: 'PICKUP', loc: elsewhere, events: fire(at('02:00'), 40) });
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('times the kitchen from sent to ready, overall, by order type and by hour', async () => {
    const report = await store.report(location, { from: day, to: day }, clock.now());
    expect(report.timeZone).toBe('America/Los_Angeles');
    // Minutes 5, 8, 10, 10, 10, 12, 14, 15, 20 → median 10; 90th: 15 + 0.2 × 5 = 16.
    expect(report.kitchen).toMatchObject({
      orders: 9,
      medianSeconds: 600,
      p90Seconds: 960,
      notMeasured: 1,
    });
    expect(report.kitchen.byType).toEqual([
      // 10, 10, 12, 15 → 11; 12 + 0.7 × 3 = 14.1
      { type: 'DELIVERY', orders: 4, medianSeconds: 660, p90Seconds: 846, notMeasured: 0 },
      { type: 'DINE_IN', orders: 1, medianSeconds: 480, p90Seconds: 480, notMeasured: 0 },
      // 5, 10, 14, 20 → 12; 14 + 0.7 × 6 = 18.2; the order not fired yet is not measured.
      { type: 'PICKUP', orders: 4, medianSeconds: 720, p90Seconds: 1092, notMeasured: 1 },
    ]);
    expect(report.kitchen.byHour).toEqual([
      { hour: 0, orders: 1, medianSeconds: 300, p90Seconds: 300 },
      // 10, 12, 14, 15 → 13; 14 + 0.7 × 1 = 14.7
      { hour: 18, orders: 4, medianSeconds: 780, p90Seconds: 882 },
      // 8, 10, 10, 20 → 10; 10 + 0.7 × 10 = 17
      { hour: 19, orders: 4, medianSeconds: 600, p90Seconds: 1020 },
    ]);
  });

  it('counts every order the sales report counts, measured or not', async () => {
    const report = await store.report(location, { from: day, to: day }, clock.now());
    const sales = await new SalesReportStore(db).report(
      location,
      { from: day, to: day },
      clock.now(),
    );
    expect(report.kitchen.orders + report.kitchen.notMeasured).toBe(sales.totals.orders);
    const deliveries = sales.channels
      .filter((c) => c.fulfillmentType === 'DELIVERY')
      .reduce((s, c) => s + c.orders, 0);
    expect((report.delivery?.deliveries ?? 0) + (report.delivery?.notMeasured ?? 0)).toBe(
      deliveries,
    );
  });

  it('times deliveries: waiting for a driver, on the road, door to door, and the late ones', async () => {
    const report = await store.report(location, { from: day, to: day }, clock.now());
    expect(report.delivery).toEqual({
      deliveries: 3,
      notMeasured: 1,
      // 5, 5, 8 → 5; 5 + 0.8 × 3 = 7.4
      waitMedianSeconds: 300,
      waitP90Seconds: 444,
      // 15, 20, 35 → 20; 20 + 0.8 × 15 = 32
      roadMedianSeconds: 1200,
      roadP90Seconds: 1920,
      // 40, 55, 60 → 55; 55 + 0.8 × 5 = 59
      doorMedianSeconds: 3300,
      doorP90Seconds: 3540,
      lateThresholdSeconds: 2700,
      late: 2,
      lateBps: 6667,
    });
    expect(report.drivers).toEqual([
      // Road 20 and 15; door 40 and 60.
      {
        employeeId: ana,
        name: 'Ana',
        deliveries: 2,
        roadMedianSeconds: 1050,
        doorMedianSeconds: 3000,
      },
      {
        employeeId: ben,
        name: 'Ben',
        deliveries: 1,
        roadMedianSeconds: 2100,
        doorMedianSeconds: 3300,
      },
    ]);
  });

  it('times pickup orders from sent to picked up', async () => {
    const report = await store.report(location, { from: day, to: day }, clock.now());
    // 6, 15, 20 → 15; 15 + 0.8 × 5 = 19. Not measured: never picked up, and not fired.
    expect(report.pickup).toEqual({
      orders: 3,
      medianSeconds: 900,
      p90Seconds: 1140,
      notMeasured: 2,
    });
  });

  it('is empty for a range with no orders, and leaves out deliveries and pickups it has none of', async () => {
    const report = await store.report(
      location,
      { from: '2026-11-01', to: '2026-11-01' },
      clock.now(),
    );
    expect(report.kitchen).toEqual({
      orders: 0,
      medianSeconds: null,
      p90Seconds: null,
      notMeasured: 0,
      byType: [],
      byHour: [],
    });
    expect(report.delivery).toBeNull();
    expect(report.pickup).toBeNull();
    expect(report.drivers).toEqual([]);
  });

  it('compares the headline times with the day before (w53)', async () => {
    const report = await store.report(location, { from: day, to: day }, clock.now());
    // Sunday had one pickup, 40 minutes in the kitchen, and no deliveries.
    expect(report.comparison?.previous).toEqual({ from: '2026-11-08', to: '2026-11-08' });
    expect(report.comparison?.hadPrevious).toBe(true);
    const deliveries = report.delivery?.deliveries ?? -1;
    const late = report.delivery?.late ?? -1;
    expect(report.comparison?.figures).toEqual({
      // 10 min against 40: −30 min, −75%; 16 min against 40: −24 min, −60%.
      kitchenMedianSeconds: { now: 600, before: 2400, change: -1800, changeBps: -7500 },
      kitchenP90Seconds: { now: 960, before: 2400, change: -1440, changeBps: -6000 },
      // No deliveries on Sunday: nothing to compare the times with.
      doorMedianSeconds: null,
      roadMedianSeconds: null,
      deliveries: { now: deliveries, before: 0, change: deliveries, changeBps: null },
      lateDeliveries: { now: late, before: 0, change: late, changeBps: null },
    });
    const empty = await store.report(
      location,
      { from: '2026-11-02', to: '2026-11-02' },
      clock.now(),
    );
    expect(empty.comparison?.hadPrevious).toBe(false);
    expect(empty.comparison?.figures['kitchenMedianSeconds']).toBeNull();
  });

  it('includes the next day when the range covers it, and reads only its own location', async () => {
    const two = await store.report(location, { from: day, to: '2026-11-10' }, clock.now());
    expect(two.kitchen.orders).toBe(10);
    const other = await store.report(elsewhere, { from: day, to: day }, clock.now());
    expect(other.kitchen).toMatchObject({ orders: 1, medianSeconds: 2400 });
    expect(other.delivery).toBeNull();
  });
});
