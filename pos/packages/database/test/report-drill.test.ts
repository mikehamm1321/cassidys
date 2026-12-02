import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { REPORT_DRILL_LIMIT, ReportDrillSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OrderStore } from '../src/orders/store';
import { TenderStore } from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { ReportDrillStore } from '../src/reports/drill';
import { DeliveryReportStore } from '../src/reports/delivery';
import { OperationsReportStore } from '../src/reports/operations';
import { SalesReportStore } from '../src/reports/sales';
import { ServiceReportStore } from '../src/reports/service';
import { SummaryReportStore } from '../src/reports/summary';
import {
  ITEMS,
  addEmployee,
  driverShift,
  reportShop,
  trip,
  writeOrder,
  type ReportShop,
} from './helpers/report-orders';

/**
 * RPT-R56 (audit G7): the orders behind a figure. Monday 2026-11-09 in Los Angeles (PST,
 * UTC−8: 11:30 AM is 19:30Z, 6 PM is 02:00Z on the 10th). Counted orders, by hand:
 *  O1 #1 counter pickup, taken by Ana, sent 11:30 AM, ready 11:45: 30.00. Paid 30.00 cash,
 *        completed, and 5.00 refunded the same day (Ben).
 *  O2 #2 phone delivery, Ben, sent 6:00 PM, Zone A, 25.00 + 3.00 fee; Dee's trip, delivered
 *        6:50 PM: door to door 50 minutes (over 45).
 *  O3 #3 phone delivery, Ben, sent 6:10 PM, no zone, Bread Sticks 20.00; Dee's trip,
 *        delivered 6:40 PM: door to door 30 minutes.
 *  O4 #4 web pickup (nobody takes a web order), sent 6:20 PM, Cheese 18.00 − 2.00 coupon = 16.00.
 *  O5 #5 counter pickup with nobody recorded, sent 11:45 AM: 12.00.
 * Not counted: a cancelled counter order (#6, 40.00), a draft, another shop's order, and
 * Sunday 2026-11-08's order #9 (8.00, 6 PM).
 * By channel: counter 2 orders 42.00, phone 2 45.00, web 1 16.00; delivery 2 45.00; all 5
 * orders, 103.00. By hour sent: 11 AM 2 (42.00), 6 PM 3 (61.00). O1 is the only order with
 * a kitchen time (fired 11:30, ready 11:45). O1's customer (Dana Quill) is never in a
 * drill-down.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('report drill-down (RPT-R56)', () => {
  let db: Db, store: ReportDrillStore, shop: ReportShop, other: ReportShop, crowd: ReportShop;
  const monday = { from: '2026-11-09', to: '2026-11-09' };
  const at = new Date('2026-11-10T18:00:00Z');
  const z = (hhmmss: string, day = '2026-11-10') => new Date(`${day}T${hhmmss}Z`);
  const ana = systemIdGen.next(),
    ben = systemIdGen.next(),
    dee = systemIdGen.next();
  const ids = { O1: '', O2: '', O3: '', O4: '', O5: '', SUN: '' };
  const fee = [{ kind: 'DELIVERY' as const, label: 'Delivery fee', cents: 300, taxable: false }];

  /** Sent (and fired) at `when` by `employeeId` (null: nobody on the event). */
  async function send(
    s: ReportShop,
    orderId: string,
    when: Date,
    employeeId: string | null,
  ): Promise<void> {
    for (const [i, type] of ['OrderSubmitted', 'OrderFired'].entries())
      await sql`INSERT INTO order_events(id,order_id,location_id,revision,seq,type,payload,device_id,employee_id,occurred_at,recorded_at)
        VALUES(${systemIdGen.next()},${orderId},${s.locationId},1,${100 + i},${type},${JSON.stringify({ type })}::jsonb,${s.actor.deviceId},${employeeId},${when},${when})`.execute(
        db,
      );
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_drill'),
    });
    await resetAndMigrate(db);
    store = new ReportDrillStore(db);
    shop = await reportShop(db);
    other = await reportShop(db);
    crowd = await reportShop(db);
    await addEmployee(db, shop.locationId, ana, 'Ana', 'CASHIER');
    await addEmployee(db, shop.locationId, ben, 'Ben', 'MANAGER');
    await addEmployee(db, shop.locationId, dee, 'Dee');

    ids.O1 = await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 1,
      status: 'READY',
      lines: [{ item: ITEMS.combination, cents: 3000 }],
    });
    await send(shop, ids.O1, z('19:30:00', '2026-11-09'), ana);
    await sql`INSERT INTO order_events(id,order_id,location_id,revision,seq,type,payload,device_id,employee_id,occurred_at,recorded_at)
      VALUES(${systemIdGen.next()},${ids.O1},${shop.locationId},1,102,'OrderReady','{"type":"OrderReady"}'::jsonb,${shop.actor.deviceId},NULL,${z('19:45:00', '2026-11-09')},${z('19:45:00', '2026-11-09')})`.execute(
      db,
    );
    ids.O2 = await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 2,
      channel: 'PHONE',
      type: 'DELIVERY',
      lines: [{ item: ITEMS.combination, cents: 2500 }],
      zone: { id: 'zone_a', name: 'Zone A' },
      fees: fee,
    });
    await send(shop, ids.O2, z('02:00:00'), ben);
    ids.O3 = await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 3,
      channel: 'PHONE',
      type: 'DELIVERY',
      lines: [{ item: ITEMS.sticks, cents: 2000 }],
    });
    await send(shop, ids.O3, z('02:10:00'), ben);
    ids.O4 = await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 4,
      channel: 'WEB',
      lines: [{ item: ITEMS.cheese, cents: 1800 }],
      discounts: [{ kind: 'COUPON', label: 'SAVE2', cents: 200 }],
    });
    await send(shop, ids.O4, z('02:20:00'), null);
    ids.O5 = await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 5,
      lines: [{ item: ITEMS.combination, cents: 1200 }],
    });
    await send(shop, ids.O5, z('19:45:00', '2026-11-09'), null);
    await sql`UPDATE orders SET created_employee_id = NULL WHERE id = ${ids.O5}`.execute(db);
    // Not counted.
    await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 6,
      status: 'CANCELLED',
      sentAt: '2026-11-10T02:30:00Z',
      lines: [{ item: ITEMS.combination, cents: 4000 }],
    });
    await writeOrder(db, shop, {
      date: '2026-11-09',
      status: 'DRAFT',
      lines: [{ item: ITEMS.combination, cents: 1500 }],
    });
    await writeOrder(db, other, {
      date: '2026-11-09',
      displayNumber: 1,
      sentAt: '2026-11-10T02:00:00Z',
      lines: [{ item: ITEMS.combination, cents: 9900 }],
    });
    ids.SUN = await writeOrder(db, shop, {
      date: '2026-11-08',
      displayNumber: 9,
      sentAt: '2026-11-09T02:00:00Z',
      lines: [{ item: ITEMS.combination, cents: 800 }],
    });

    // Dee's trip: O3 delivered 6:40 PM, O2 6:50 PM.
    const shift = await driverShift(db, shop, dee, z('01:00:00'), z('06:00:00'));
    await trip(db, shop, { id: dee, shift }, z('02:25:00'), [
      { orderId: ids.O3, delivered: z('02:40:00') },
      { orderId: ids.O2, delivered: z('02:50:00') },
    ]);

    // O1 paid, completed, then 5.00 refunded the same business day.
    const clock = fakeClock('2026-11-09T20:00:00Z');
    const orders = new OrderStore(db, clock, systemIdGen);
    const revisionOf = async (id: string) => (await orders.get(id))?.revision ?? 0;
    const actor = { employeeId: ben, deviceId: shop.actor.deviceId };
    const paid = await new TenderStore(db, clock, systemIdGen).record(
      shop.locationId,
      {
        orderId: ids.O1,
        expectedRevision: await revisionOf(ids.O1),
        tender: 'CASH',
        amountCents: 3000,
        tenderedCents: 3000,
      },
      { actor, key: systemIdGen.next(), canRecord: true },
    );
    const current = await orders.get(ids.O1);
    if (current === undefined) throw new Error('Missing fixture order');
    await orders.revise(ids.O1, current.revision, {
      snapshot: { ...current, fulfillmentStatus: 'COMPLETED', revision: current.revision + 1 },
      actor,
      occurredAt: clock.now(),
      events: [{ type: 'OrderCompleted' }],
    });
    await new TenderRefundStore(db, clock, systemIdGen).refund(
      shop.locationId,
      {
        paymentId: paid.paymentId,
        orderId: ids.O1,
        expectedRevision: await revisionOf(ids.O1),
        amountCents: 500,
        reason: 'Quality',
      },
      { actor, key: systemIdGen.next(), canRefund: true },
    );

    // O1's customer: in the order, never in a drill-down.
    const customer = systemIdGen.next();
    await db
      .insertInto('customers')
      .values({ id: customer, location_id: shop.locationId, name: 'Dana Quill' })
      .execute();
    await sql`UPDATE orders SET customer_id = ${customer} WHERE id = ${ids.O1}`.execute(db);

    // 205 orders in one day at another shop, one a minute from 5 PM (01:00Z), 10.00 each.
    for (let i = 0; i < 205; i += 1)
      await writeOrder(db, crowd, {
        date: '2026-11-09',
        displayNumber: i + 1,
        sentAt: new Date(z('01:00:00').getTime() + i * 60_000).toISOString(),
        lines: [{ item: ITEMS.combination, cents: 1000 }],
      });
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
  });

  const drill = (filters: Parameters<ReportDrillStore['orders']>[2], range = monday, s = shop) =>
    store.orders(s.locationId, range, filters, at).then((r) => ReportDrillSchema.parse(r));
  const numbers = (r: { rows: { displayNumber: number | null }[] }) =>
    r.rows.map((x) => x.displayNumber);

  it('lists every counted order of the dates, newest sent first, with its row', async () => {
    const r = await drill({});
    expect(numbers(r)).toEqual([4, 3, 2, 5, 1]);
    expect(r.total).toBe(5);
    expect(r.truncated).toBe(false);
    expect(r.totals).toEqual({ netCents: 10300, refundCents: 500, netAfterRefundsCents: 9800 });
    expect(r.rows.find((x) => x.displayNumber === 2)).toEqual({
      orderId: ids.O2,
      displayNumber: 2,
      businessDate: '2026-11-09',
      sentAt: '2026-11-10T02:00:00.000Z',
      channel: 'PHONE',
      fulfillmentType: 'DELIVERY',
      takenBy: { kind: 'EMPLOYEE', name: 'Ben' },
      netCents: 2500,
      refundCents: 0,
      status: 'COMPLETED',
      paymentStatus: 'UNPAID',
    });
    const o1 = r.rows.find((x) => x.displayNumber === 1);
    expect(o1).toMatchObject({ takenBy: { kind: 'EMPLOYEE', name: 'Ana' }, netCents: 3000 });
    expect(o1?.refundCents).toBe(500);
    expect(r.rows.find((x) => x.displayNumber === 4)?.takenBy).toEqual({
      kind: 'CHANNEL',
      name: 'Website',
    });
    expect(r.rows.find((x) => x.displayNumber === 5)?.takenBy).toEqual({
      kind: 'UNRECORDED',
      name: 'Not recorded',
    });
  });

  it('never carries a customer name, phone or address', async () => {
    const text = JSON.stringify(await drill({}));
    expect(text).toContain('"channel":"PHONE"'); // the channel, never a phone number
    expect(text).not.toMatch(/Dana|Quill/);
    // No key that would carry one: customer, phone, address, note, position, zone name.
    expect(text).not.toMatch(/"[a-z]*(customer|phone|address|note|latitude|zonename)[a-z]*":/i);
  });

  it('narrows by each filter, as the report it opens from counts', async () => {
    expect(numbers(await drill({ channel: 'COUNTER' }))).toEqual([5, 1]);
    expect(numbers(await drill({ channel: 'WEB' }))).toEqual([4]);
    expect(numbers(await drill({ type: 'DELIVERY' }))).toEqual([3, 2]);
    expect(numbers(await drill({ employee: ana }))).toEqual([1]);
    expect(numbers(await drill({ employee: ben }))).toEqual([3, 2]);
    expect(numbers(await drill({ employee: 'UNRECORDED' }))).toEqual([5]);
    expect(numbers(await drill({ hour: 18 }))).toEqual([4, 3, 2]);
    expect(numbers(await drill({ hour: 11 }))).toEqual([5, 1]);
    expect(numbers(await drill({ hour: 2 }))).toEqual([]); // 02:00Z is 6 PM here, not 2 AM
    expect(numbers(await drill({ kitchenHour: 11 }))).toEqual([1]);
    expect(numbers(await drill({ item: 'breadsticks' }))).toEqual([3]);
    expect(numbers(await drill({ zone: 'zone_a' }))).toEqual([2]);
    expect(numbers(await drill({ zone: 'NONE' }))).toEqual([3]);
    expect(numbers(await drill({ driver: dee }))).toEqual([3, 2]);
    expect(numbers(await drill({ lateMinutes: 45 }))).toEqual([2]);
    expect(numbers(await drill({ lateMinutes: 29 }))).toEqual([3, 2]);
    expect(numbers(await drill({ order: ids.O2 }))).toEqual([2]);
    expect(numbers(await drill({ channel: 'PHONE', employee: ana }))).toEqual([]);
    // Two days, then one of them.
    const both = { from: '2026-11-08', to: '2026-11-09' };
    expect(numbers(await drill({}, both))).toEqual([4, 3, 2, 5, 1, 9]);
    expect(numbers(await drill({ date: '2026-11-08' }, both))).toEqual([9]);
    // Refunds only on the matching orders.
    expect((await drill({ channel: 'COUNTER' })).totals).toEqual({
      netCents: 4200,
      refundCents: 500,
      netAfterRefundsCents: 3700,
    });
    expect((await drill({ channel: 'PHONE' })).totals.refundCents).toBe(0);
  });

  it('adds up to the summary’s channel and order-type rows it is opened from', async () => {
    const summary = await new SummaryReportStore(db).report(shop.locationId, monday, at);
    for (const row of summary.channels) {
      const r = await drill({ channel: row.channel });
      expect([row.channel, r.total, r.totals.netCents]).toEqual([
        row.channel,
        row.orders,
        row.netCents,
      ]);
    }
    for (const row of summary.orderTypes) {
      const r = await drill({ type: row.fulfillmentType });
      expect([row.fulfillmentType, r.total, r.totals.netCents]).toEqual([
        row.fulfillmentType,
        row.orders,
        row.netCents,
      ]);
    }
    const all = await drill({});
    expect([all.total, all.totals.netCents]).toEqual([
      summary.totals.orders,
      summary.totals.netCents,
    ]);
  });

  it('adds up to the delivery report’s drivers, zones and totals, and the late deliveries', async () => {
    const delivery = await new DeliveryReportStore(db).report(shop.locationId, monday, at);
    for (const d of delivery.drivers) {
      const r = await drill({ driver: d.employeeId });
      expect([d.name, r.total]).toEqual([d.name, d.deliveries]);
    }
    expect(delivery.drivers.length).toBe(1);
    for (const zone of delivery.zones) {
      const r = await drill({ zone: zone.zoneId ?? 'NONE' });
      expect([zone.name, r.total, r.totals.netCents]).toEqual([
        zone.name,
        zone.deliveries,
        zone.netCents,
      ]);
    }
    expect(delivery.zones.length).toBe(2);
    const all = await drill({ type: 'DELIVERY' });
    expect([all.total, all.totals.netCents]).toEqual([
      delivery.totals.deliveries,
      delivery.totals.netCents,
    ]);
    const service = await new ServiceReportStore(db).report(shop.locationId, monday, at);
    expect((await drill({ lateMinutes: 45 })).total).toBe(service.delivery?.late);
    for (const h of service.kitchen.byHour)
      expect((await drill({ kitchenHour: h.hour })).total).toBe(h.orders);
  });

  it('adds up to the hourly sales and the operations report’s people', async () => {
    const sales = await new SalesReportStore(db).report(shop.locationId, monday, at);
    for (const h of sales.hourly.filter((x) => x.orders > 0)) {
      const r = await drill({ hour: h.hour });
      expect([h.hour, r.total, r.totals.netCents]).toEqual([h.hour, h.orders, h.netCents]);
    }
    const ops = await new OperationsReportStore(db).report(shop.locationId, monday, at);
    for (const e of ops.employees.filter((x) => x.orders > 0)) {
      const r = await drill(
        e.kind === 'EMPLOYEE'
          ? { employee: e.id }
          : e.kind === 'CHANNEL'
            ? { channel: e.id as 'WEB' }
            : { employee: 'UNRECORDED' },
      );
      expect([e.name, r.total, r.totals.netCents]).toEqual([e.name, e.orders, e.netCents]);
    }
  });

  it('lists at most 200, the newest, and still counts them all', async () => {
    const r = await drill({}, monday, crowd);
    expect(r.rows).toHaveLength(REPORT_DRILL_LIMIT);
    expect(r.total).toBe(205);
    expect(r.truncated).toBe(true);
    expect(r.totals.netCents).toBe(205_000);
    expect(r.rows[0]?.displayNumber).toBe(205);
    expect(r.rows.at(-1)?.displayNumber).toBe(6);
    const sent = r.rows.map((x) => x.sentAt ?? '');
    expect([...sent].sort().reverse()).toEqual(sent);
  });
});
