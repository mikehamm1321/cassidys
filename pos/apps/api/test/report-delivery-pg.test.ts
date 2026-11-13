import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DeliveryReportSchema, type OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, OrderStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Wave 16 (w53): the delivery report through the hub. The shop's position is its
 * route-suggestion setting (36.91 N). Monday 2026-11-09 (PST, UTC−8):
 *  #21 sent 6:00 PM, promised 6:45, Zone A, 0.02° north (1.38 mi), 30.00 + 3.00 fee; Dee out
 *      6:20, delivered 6:50: road 30 min, door 50, 5 minutes late.
 *  #22 sent 6:10 PM, no promise, no zone or position, 20.00; not delivered yet.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('delivery report route (w53)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuVersionId: string;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  const SHOP = { latitude: 36.91, longitude: -121.7569 };
  const dee = systemIdGen.next();
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function delivery(opts: {
    number: number;
    sent: string;
    cents: number;
    promised?: string;
    zone?: boolean;
    status?: OrderSnapshot['fulfillmentStatus'];
  }): Promise<string> {
    const id = systemIdGen.next();
    const now = '2026-11-09T20:00:00.000Z';
    const fees = opts.zone
      ? [{ kind: 'DELIVERY' as const, label: 'Delivery fee', cents: 300, taxable: false }]
      : [];
    const feeCents = fees.reduce((s, f) => s + f.cents, 0);
    const actor = { deviceId: staff.deviceId, employeeId: staff.manager.employeeId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: opts.status ?? 'COMPLETED',
      paymentStatus: 'UNPAID',
      displayNumber: opts.number,
      businessDate: '2026-11-09',
      cart: {
        lines: [
          {
            lineId: 'l0',
            itemId: 'pizza_combination',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      menuVersionId,
      pricedAt: now,
      submittedAt: opts.sent,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      ...(opts.zone
        ? {
            delivery: {
              menuVersionId,
              checkedAt: now,
              eligibility: {
                status: 'MATCH' as const,
                zoneId: 'zone_a',
                zoneName: 'Zone A',
                feeCents,
                minimumSubtotalCents: 0,
              },
              location: {
                status: 'MATCH' as const,
                coordinates: { latitude: SHOP.latitude + 0.02, longitude: SHOP.longitude },
                precision: 'ROOFTOP' as const,
                provider: 'synthetic',
                lookedUpAt: now,
                freshUntil: now,
                source: 'CACHE' as const,
                stale: false,
              },
              notices: [],
            },
          }
        : {}),
      ...(opts.promised === undefined
        ? {}
        : {
            promise: {
              promisedAt: opts.promised,
              calculatedAt: opts.sent,
              timeZone: 'America/Los_Angeles',
              basis: 'BASE_PLUS_LOAD' as const,
              baseMinutes: 30,
              loadMinutes: 0,
              openOrders: 0,
            },
          }),
      quote: {
        ok: true,
        menuVersionId,
        lines: [
          {
            lineId: 'l0',
            itemId: 'pizza_combination',
            itemName: 'Combination',
            variantId: 'large',
            variantName: 'Large',
            sizeKey: 'large',
            quantity: 1,
            taxCategoryId: 'prepared_food',
            components: [{ kind: 'BASE', label: 'Combination', cents: opts.cents }],
            unitCents: opts.cents,
            extendedCents: opts.cents,
            discountCents: 0,
            taxableCents: opts.cents,
            toppingCount: 0,
            kitchen: { name: 'Combination', modifiers: [] },
          },
        ],
        adjustments: [],
        fees,
        taxes: [],
        subtotalCents: opts.cents,
        discountCents: 0,
        feeCents,
        taxCents: 0,
        totalCents: opts.cents + feeCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    // The hub holds a business date to the day it was recorded: noon that Monday.
    await new OrderStore(db, fakeClock(now), systemIdGen).create({
      snapshot,
      actor,
      occurredAt: new Date(now),
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
    });
    for (const [i, type] of ['OrderSubmitted', 'OrderFired'].entries())
      await sql`INSERT INTO order_events(id,order_id,location_id,revision,seq,type,payload,device_id,employee_id,occurred_at,recorded_at)
        VALUES(${systemIdGen.next()},${id},${location},1,${100 + i},${type},${JSON.stringify({ type })}::jsonb,${staff.deviceId},NULL,${opts.sent},${opts.sent})`.execute(
        db,
      );
    return id;
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_delivery'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'delivery_api',
        name: 'delivery_api',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ routeSuggestions: { shop: SHOP } }),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    menuVersionId = (await menus.publish(location)).id;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'delivery_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);

    const first = await delivery({
      number: 21,
      sent: '2026-11-10T02:00:00.000Z',
      promised: '2026-11-10T02:45:00.000Z',
      cents: 3000,
      zone: true,
    });
    await delivery({ number: 22, sent: '2026-11-10T02:10:00.000Z', cents: 2000, status: 'READY' });
    await db
      .insertInto('employees')
      .values({
        id: dee,
        location_id: location,
        display_name: 'Dee',
        role_id: 'DRIVER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    const shift = systemIdGen.next(),
      run = systemIdGen.next();
    await sql`INSERT INTO driver_shifts(id,location_id,employee_id,bank_cents,status,availability,version,opened_at,closed_at)
      VALUES(${shift},${location},${dee},0,'CLOSED','UNAVAILABLE',2,'2026-11-10T01:00:00Z','2026-11-10T06:00:00Z')`.execute(
      db,
    );
    await sql`INSERT INTO delivery_runs(id,location_id,shift_id,employee_id,version,status,departed_at,returned_at)
      VALUES(${run},${location},${shift},${dee},2,'RETURNED','2026-11-10T02:20:00Z','2026-11-10T03:00:00Z')`.execute(
      db,
    );
    await sql`INSERT INTO delivery_run_stops(location_id,run_id,order_id,position,delivered_at,active)
      VALUES(${location},${run},${first},1,'2026-11-10T02:50:00Z',false)`.execute(db);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const day = 'from=2026-11-09&to=2026-11-09';

  it('serves the report, measuring distance from the shop’s own position', async () => {
    const res = await get(`/v1/reports/delivery?${day}`);
    expect(res.statusCode, res.body).toBe(200);
    const r = DeliveryReportSchema.parse(res.json());
    expect(r.totals).toEqual({
      deliveries: 2,
      netCents: 5000,
      shareBps: 10_000,
      allNetCents: 5000,
      feeCents: 300,
      averageCents: 2500,
    });
    expect(r.promise).toMatchObject({ measured: 1, notMeasured: 1, onTime: 0, late: 1 });
    expect(r.distances.shopKnown).toBe(true);
    expect(r.distances.noPosition).toBe(1);
    expect(r.distances.rows.map((d) => d.deliveries)).toEqual([0, 1, 0, 0]);
    // No customer anywhere in the report.
    expect(res.body).not.toMatch(/customer|address|phone/i);
  });

  it('downloads each table as CSV, named for the dates, times in the shop’s time zone', async () => {
    const late = await get(`/v1/reports/delivery/late.csv?${day}`);
    expect(late.statusCode).toBe(200);
    expect(late.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(late.headers['content-disposition']).toBe(
      'attachment; filename="delivery-late-2026-11-09-to-2026-11-09.csv"',
    );
    expect(late.body).toBe(
      'Order,Business date,Promised,Delivered,Minutes late\r\n' +
        '#21,2026-11-09,2026-11-09 18:45,2026-11-09 18:50,5\r\n',
    );
    const drivers = await get(`/v1/reports/delivery/drivers.csv?${day}`);
    expect(drivers.body).toBe(
      'Driver,Deliveries,Trips,Stops a trip,On the road (min),Door to door (min),Measured,On time %\r\n' +
        'Dee,1,1,1.00,30.0,50.0,1,0.00\r\n',
    );
    const distances = await get(`/v1/reports/delivery/distances.csv?${day}`);
    expect(distances.body).toBe(
      'Distance,Deliveries,Net,Measured,On time %,Door to door (min)\r\n' +
        'Under 1 mile,0,0.00,0,,\r\n' +
        '1 to 2 miles,1,30.00,1,0.00,50.0\r\n' +
        '2 to 3 miles,0,0.00,0,,\r\n' +
        'Over 3 miles,0,0.00,0,,\r\n' +
        'No position stored,1,,,,\r\n',
    );
    const zones = await get(`/v1/reports/delivery/zones.csv?${day}`);
    expect(zones.body).toBe(
      'Zone,Fees,Deliveries,Net,Measured,On time %,Door to door (min)\r\n' +
        'Zone A,3.00,1,30.00,1,0.00,50.0\r\n' +
        'No zone recorded,0.00,1,20.00,0,,\r\n',
    );
    const hours = await get(`/v1/reports/delivery/hours.csv?${day}`);
    expect(hours.body).toBe(
      'Hour,Deliveries,Net,Measured,On time %,Door to door (min)\r\n' +
        '18:00,2,50.00,1,0.00,50.0\r\n',
    );
  });

  it('is for managers, with the same range rules as the sales report', async () => {
    expect((await get(`/v1/reports/delivery?${day}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/delivery/late.csv?${day}`, 'cashier')).statusCode).toBe(403);
    expect((await get('/v1/reports/delivery?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/delivery?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/delivery?from=2026-11-09')).statusCode).toBe(400);
    expect((await get(`/v1/reports/delivery/tips.csv?${day}`)).statusCode).toBe(404);
    expect((await get(`/v1/reports/delivery/late.json?${day}`)).statusCode).toBe(404);
  });
});
