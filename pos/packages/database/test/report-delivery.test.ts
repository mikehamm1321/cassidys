import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeliveryReportSchema, type DeliveryReport } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { DeliveryReportStore, distanceBand } from '../src/reports/delivery';
import { ServiceReportStore } from '../src/reports/service';
import { SummaryReportStore } from '../src/reports/summary';
import {
  ITEMS,
  addEmployee,
  driverShift,
  reportShop,
  trip,
  writeOrder,
  type OrderSpec,
  type ReportShop,
} from './helpers/report-orders';

/**
 * Wave 16 (w53): the delivery report. Monday 2026-11-09 in Watsonville (PST, UTC−8; 6 PM is
 * 02:00Z on the 10th). The shop stands at 36.91 N; a position straight north of it is
 * 111,195 m a degree (mean Earth radius), so 0.007° is 0.48 mi, 0.02° 1.38 mi, 0.04° 2.76 mi
 * and 0.08° 5.53 mi. Each delivery: sent (and fired), promised, zone, distance, net, fee:
 *
 *  D1 #11 6:00 PM, promised 6:45, Zone A, 0.48 mi, 30.00, 3.00. Ana, trip 1 out 6:20,
 *         delivered 6:40: road 20 min, door 40, on time.
 *  D2 #12 6:05 PM, promised 6:50, Zone A, 1.38 mi, 30.00 − 5.00 coupon = 25.00, 3.00. Ana,
 *         trip 1, delivered 6:58: road 38, door 53, 8 minutes late.
 *  D3 #13 6:30 PM, promised 7:15, Zone B, 2.76 mi, 40.00, 4.00. Ben, trip 2 out 6:55,
 *         delivered 7:27:30: road 32.5, door 57.5, 12.5 minutes late (13 on the list).
 *  D4 #14 7:10 PM, promised 7:55, no zone and no position, 20.00, 3.00. Ana, trip 3 out 7:30,
 *         delivered 7:55 to the minute: road 25, door 45, on time (at the promise is on time).
 *  D5 #15 8:15 PM, promised 9:00, Zone B, 5.53 mi, 35.00, 4.00. Ben: trip 4 out 8:35, no
 *         answer; trip 5 out 9:10, delivered 9:30: road 20, door 75, 30 minutes late.
 *  D6 #16 8:40 PM, no promised time, Zone A, 0.48 mi, 15.00, 3.00. Ben, trip 5, delivered
 *         9:20: road 10, door 40; not measured against a promise.
 *  D7 #17 8:50 PM, promised 9:35, Zone A, 1.38 mi, 18.00, 3.00; not delivered yet.
 *  A pickup #18 at 6:10 PM, 50.00; a cancelled delivery; another shop's delivery.
 * Deliveries 7, net 183.00 of 233.00 in all (78.54%), fees 23.00, 26.14 a delivery.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('delivery report (w53)', () => {
  let db: Db, store: DeliveryReportStore, shop: ReportShop, other: ReportShop;
  const monday = { from: '2026-11-09', to: '2026-11-09' };
  const at = new Date('2026-11-10T18:00:00Z');
  const SHOP = { latitude: 36.91, longitude: -121.7569 };
  const north = (degrees: number) => ({
    latitude: SHOP.latitude + degrees,
    longitude: SHOP.longitude,
  });
  const zoneA = { id: 'zone_a', name: 'Zone A' };
  const zoneB = { id: 'zone_b', name: 'Zone B' };
  const z = (hhmmss: string, day = '2026-11-10') => new Date(`${day}T${hhmmss}Z`);
  const ana = systemIdGen.next(),
    ben = systemIdGen.next();
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_delivery'),
    });
    await resetAndMigrate(db);
    store = new DeliveryReportStore(db);
    shop = await reportShop(db);
    other = await reportShop(db);
    await addEmployee(db, shop.locationId, ana, 'Ana');
    await addEmployee(db, shop.locationId, ben, 'Ben');
    const anaShift = await driverShift(db, shop, ana, z('01:00:00'), z('08:00:00'));
    const benShift = await driverShift(db, shop, ben, z('01:00:00'), z('08:00:00'));

    const delivery = (
      name: string,
      displayNumber: number,
      sent: string,
      cents: number,
      more: Partial<OrderSpec>,
    ) =>
      writeOrder(db, shop, {
        date: '2026-11-09',
        channel: 'PHONE',
        type: 'DELIVERY',
        displayNumber,
        sentAt: `2026-11-10T${sent}Z`,
        lines: [{ item: ITEMS.combination, cents }],
        ...more,
      }).then((id) => {
        ids[name] = id;
        return id;
      });
    const fee = (cents: number) => [
      { kind: 'DELIVERY' as const, label: 'Delivery fee', cents, taxable: false },
    ];
    const d1 = await delivery('D1', 11, '02:00:00', 3000, {
      promisedAt: '2026-11-10T02:45:00Z',
      zone: zoneA,
      position: north(0.007),
      fees: fee(300),
    });
    const d2 = await delivery('D2', 12, '02:05:00', 3000, {
      promisedAt: '2026-11-10T02:50:00Z',
      zone: zoneA,
      position: north(0.02),
      fees: fee(300),
      discounts: [{ kind: 'COUPON', label: 'PIZZA5', cents: 500 }],
    });
    const d3 = await delivery('D3', 13, '02:30:00', 4000, {
      promisedAt: '2026-11-10T03:15:00Z',
      zone: zoneB,
      position: north(0.04),
      fees: fee(400),
    });
    const d4 = await delivery('D4', 14, '03:10:00', 2000, {
      promisedAt: '2026-11-10T03:55:00Z',
      fees: fee(300),
    });
    const d5 = await delivery('D5', 15, '04:15:00', 3500, {
      promisedAt: '2026-11-10T05:00:00Z',
      zone: zoneB,
      position: north(0.08),
      fees: fee(400),
    });
    const d6 = await delivery('D6', 16, '04:40:00', 1500, {
      zone: zoneA,
      position: north(0.007),
      fees: fee(300),
    });
    await delivery('D7', 17, '04:50:00', 1800, {
      status: 'READY',
      promisedAt: '2026-11-10T05:35:00Z',
      zone: zoneA,
      position: north(0.02),
      fees: fee(300),
    });
    await writeOrder(db, shop, {
      date: '2026-11-09',
      displayNumber: 18,
      sentAt: '2026-11-10T02:10:00Z',
      lines: [{ item: ITEMS.combination, cents: 5000 }],
    });
    await delivery('cancelled', 19, '02:20:00', 2500, {
      status: 'CANCELLED',
      promisedAt: '2026-11-10T03:05:00Z',
      zone: zoneA,
      position: north(0.007),
      fees: fee(300),
    });
    await writeOrder(db, other, {
      date: '2026-11-09',
      type: 'DELIVERY',
      sentAt: '2026-11-10T02:00:00Z',
      lines: [{ item: ITEMS.combination, cents: 3000 }],
      zone: zoneA,
      fees: fee(300),
    });

    const a = { id: ana, shift: anaShift },
      b = { id: ben, shift: benShift };
    await trip(db, shop, a, z('02:20:00'), [
      { orderId: d1, delivered: z('02:40:00') },
      { orderId: d2, delivered: z('02:58:00') },
    ]);
    await trip(db, shop, b, z('02:55:00'), [{ orderId: d3, delivered: z('03:27:30') }]);
    await trip(db, shop, a, z('03:30:00'), [{ orderId: d4, delivered: z('03:55:00') }]);
    await trip(db, shop, b, z('04:35:00'), [{ orderId: d5, delivered: null }]);
    await trip(db, shop, b, z('05:10:00'), [
      { orderId: d6, delivered: z('05:20:00') },
      { orderId: d5, delivered: z('05:30:00') },
    ]);
  });
  afterAll(async () => {
    await db.destroy();
  });

  const report = async (shopAt: typeof SHOP | undefined = SHOP): Promise<DeliveryReport> =>
    DeliveryReportSchema.parse(await store.report(shop.locationId, monday, at, shopAt));

  it('deliveries, their sales and share of all sales, fees and the average ticket', async () => {
    const r = await report();
    expect(r.totals).toEqual({
      deliveries: 7,
      netCents: 18300,
      shareBps: 7854,
      allNetCents: 23300,
      feeCents: 2300,
      averageCents: 2614,
    });
    // The business summary's delivery order type and delivery fees, to the cent.
    const summary = await new SummaryReportStore(db).report(shop.locationId, monday, at);
    const type = summary.orderTypes.find((t) => t.fulfillmentType === 'DELIVERY');
    expect([type?.orders, type?.netCents, type?.shareBps]).toEqual([7, 18300, 7854]);
    expect(summary.figures.deliveryFeeCents.now).toBe(r.totals.feeCents);
    expect(summary.totals.netCents).toBe(r.totals.allNetCents);
  });

  it('promised against delivered: on time, late and the late list with no customer', async () => {
    const r = await report();
    // Measured: D1–D5. On time D1, D4; late D2 8 min, D3 12.5, D5 30: 3030 s / 3 = 1010 s.
    expect(r.promise).toEqual({
      measured: 5,
      notMeasured: 2,
      onTime: 2,
      late: 3,
      onTimeBps: 4000,
      averageLateSeconds: 1010,
    });
    expect(r.late).toEqual([
      {
        orderId: ids['D5'],
        displayNumber: 15,
        businessDate: '2026-11-09',
        promisedAt: '2026-11-10T05:00:00.000Z',
        deliveredAt: '2026-11-10T05:30:00.000Z',
        minutesLate: 30,
      },
      {
        orderId: ids['D3'],
        displayNumber: 13,
        businessDate: '2026-11-09',
        promisedAt: '2026-11-10T03:15:00.000Z',
        deliveredAt: '2026-11-10T03:27:30.000Z',
        minutesLate: 13,
      },
      {
        orderId: ids['D2'],
        displayNumber: 12,
        businessDate: '2026-11-09',
        promisedAt: '2026-11-10T02:50:00.000Z',
        deliveredAt: '2026-11-10T02:58:00.000Z',
        minutesLate: 8,
      },
    ]);
  });

  it('by driver: deliveries, trips, stops a trip, average times and on time', async () => {
    const r = await report();
    expect(r.drivers).toEqual([
      // D1, D2, D4 on trips 1 and 3. Road (20 + 38 + 25) / 3 = 27 min 40 s; door (40 + 53 +
      // 45) / 3 = 46 min; on time 2 of 3.
      {
        employeeId: ana,
        name: 'Ana',
        deliveries: 3,
        runs: 2,
        stopsPerRunHundredths: 150,
        roadAverageSeconds: 1660,
        doorAverageSeconds: 2760,
        measured: 3,
        onTimeBps: 6667,
      },
      // D3, D5, D6 on trips 2 and 5 (trip 4 delivered nothing). Road (32.5 + 20 + 10) / 3 =
      // 20 min 50 s; door (57.5 + 75 + 40) / 3 = 57.5 min; D6 had no promise.
      {
        employeeId: ben,
        name: 'Ben',
        deliveries: 3,
        runs: 2,
        stopsPerRunHundredths: 150,
        roadAverageSeconds: 1250,
        doorAverageSeconds: 3450,
        measured: 2,
        onTimeBps: 0,
      },
    ]);
    // The service report counts the same deliveries per driver.
    const service = await new ServiceReportStore(db).report(shop.locationId, monday, at);
    expect(service.drivers.map((d) => [d.employeeId, d.deliveries])).toEqual(
      r.drivers.map((d) => [d.employeeId, d.deliveries]),
    );
  });

  it('by zone, the zone recorded with each order; none recorded last', async () => {
    const r = await report();
    expect(r.zones).toEqual([
      // D1, D2, D6, D7.
      {
        zoneId: 'zone_a',
        name: 'Zone A',
        feeCents: 1200,
        deliveries: 4,
        netCents: 8800,
        measured: 2,
        onTimeBps: 5000,
        doorAverageSeconds: 2660,
      },
      // D3, D5: door (57.5 + 75) / 2 = 66 min 15 s.
      {
        zoneId: 'zone_b',
        name: 'Zone B',
        feeCents: 800,
        deliveries: 2,
        netCents: 7500,
        measured: 2,
        onTimeBps: 0,
        doorAverageSeconds: 3975,
      },
      {
        zoneId: null,
        name: 'No zone recorded',
        feeCents: 300,
        deliveries: 1,
        netCents: 2000,
        measured: 1,
        onTimeBps: 10_000,
        doorAverageSeconds: 2700,
      },
    ]);
    expect(r.zones.reduce((s, x) => s + x.netCents, 0)).toBe(r.totals.netCents);
    expect(r.zones.reduce((s, x) => s + x.feeCents, 0)).toBe(r.totals.feeCents);
  });

  it('by straight-line distance from the shop, saying how many had no position', async () => {
    const r = await report();
    expect(r.distances).toEqual({
      shopKnown: true,
      noPosition: 1,
      rows: [
        // D1, D6.
        {
          band: 'UNDER_1',
          deliveries: 2,
          netCents: 4500,
          measured: 1,
          onTimeBps: 10_000,
          doorAverageSeconds: 2400,
        },
        // D2, D7 (not delivered: no door time).
        {
          band: 'FROM_1_TO_2',
          deliveries: 2,
          netCents: 4300,
          measured: 1,
          onTimeBps: 0,
          doorAverageSeconds: 3180,
        },
        {
          band: 'FROM_2_TO_3',
          deliveries: 1,
          netCents: 4000,
          measured: 1,
          onTimeBps: 0,
          doorAverageSeconds: 3450,
        },
        {
          band: 'OVER_3',
          deliveries: 1,
          netCents: 3500,
          measured: 1,
          onTimeBps: 0,
          doorAverageSeconds: 4500,
        },
      ],
    });
    // Without the shop's own position there are no distances at all.
    const blind = await store.report(shop.locationId, monday, at);
    expect(blind.distances.shopKnown).toBe(false);
    expect(blind.distances.noPosition).toBe(7);
    expect(blind.distances.rows.map((row) => row.deliveries)).toEqual([0, 0, 0, 0]);
  });

  it('by the hour each delivery was sent, in the shop’s time zone', async () => {
    const r = await report();
    expect(r.hours).toEqual([
      // D1, D2, D3: door (40 + 53 + 57.5) / 3 = 50 min 10 s.
      {
        hour: 18,
        deliveries: 3,
        netCents: 9500,
        measured: 3,
        onTimeBps: 3333,
        doorAverageSeconds: 3010,
      },
      {
        hour: 19,
        deliveries: 1,
        netCents: 2000,
        measured: 1,
        onTimeBps: 10_000,
        doorAverageSeconds: 2700,
      },
      // D5, D6, D7: door (75 + 40) / 2.
      {
        hour: 20,
        deliveries: 3,
        netCents: 6800,
        measured: 1,
        onTimeBps: 0,
        doorAverageSeconds: 3450,
      },
    ]);
  });

  it('is empty for dates without deliveries, and leaves out another shop', async () => {
    const empty = DeliveryReportSchema.parse(
      await store.report(shop.locationId, { from: '2026-10-01', to: '2026-10-01' }, at, SHOP),
    );
    expect(empty.totals).toEqual({
      deliveries: 0,
      netCents: 0,
      shareBps: 0,
      allNetCents: 0,
      feeCents: 0,
      averageCents: 0,
    });
    expect(empty.promise).toEqual({
      measured: 0,
      notMeasured: 0,
      onTime: 0,
      late: 0,
      onTimeBps: null,
      averageLateSeconds: null,
    });
    expect([empty.late, empty.drivers, empty.zones, empty.hours]).toEqual([[], [], [], []]);
    const elsewhere = await store.report(other.locationId, monday, at, SHOP);
    expect(elsewhere.totals).toMatchObject({ deliveries: 1, netCents: 3000, feeCents: 300 });
    expect(elsewhere.drivers).toEqual([]);
  });
});

describe('delivery distance bands', () => {
  it('under 1 mile, 1 to under 2, 2 to under 3, 3 or more (a mile is 1609.344 m)', () => {
    expect([0, 1609, 1610, 3218, 3219, 4828, 4829, 20_000].map(distanceBand)).toEqual([
      'UNDER_1',
      'UNDER_1',
      'FROM_1_TO_2',
      'FROM_1_TO_2',
      'FROM_2_TO_3',
      'FROM_2_TO_3',
      'OVER_3',
      'OVER_3',
    ]);
  });
});
