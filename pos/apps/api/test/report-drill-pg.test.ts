import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ReportDrillSchema,
  SummaryReportSchema,
  TrendReportSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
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
 * RPT-R56: the drill-down and the comparison modes through the hub. Los Angeles, 4 AM cutoff.
 *  Friday 2026-11-27: #1 counter 30.00 sent 6:00 PM (02:00Z on the 28th) by the manager, with
 *  the customer Dana Quill on it; #2 phone delivery 20.00 sent 6:30 PM by the cashier.
 *  Friday 2025-11-28 (52 weeks back): #1 counter 40.00. Thursday 2026-11-26: #1 counter 10.00.
 *  Fridays 2026-11-20 and 2026-11-06: 30.00 and 21.00 (11-13 and 10-30 shut).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('report drill-down and comparison routes (RPT-R56)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuVersionId: string;
  const clock = fakeClock('2026-11-29T20:00:00Z');
  const location = systemIdGen.next();
  const customer = systemIdGen.next();
  const get = (url: string, who: 'manager' | 'cashier' | 'nobody' = 'manager') =>
    app.inject({
      method: 'GET',
      url,
      ...(who === 'nobody' ? {} : { headers: staff[who].headers }),
    });

  async function order(opts: {
    date: string;
    number: number;
    sent: string;
    cents: number;
    channel?: OrderSnapshot['channel'];
    type?: OrderSnapshot['fulfillment']['type'];
    by: 'manager' | 'cashier';
  }): Promise<string> {
    const id = systemIdGen.next();
    const now = `${opts.date}T20:00:00.000Z`;
    const actor = { deviceId: staff.deviceId, employeeId: staff[opts.by].employeeId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: opts.channel ?? 'COUNTER',
      fulfillment: { type: opts.type ?? 'PICKUP' },
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'UNPAID',
      displayNumber: opts.number,
      businessDate: opts.date,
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
        fees: [],
        taxes: [],
        subtotalCents: opts.cents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: opts.cents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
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
        VALUES(${systemIdGen.next()},${id},${location},1,${100 + i},${type},${JSON.stringify({ type })}::jsonb,${staff.deviceId},${actor.employeeId},${opts.sent},${opts.sent})`.execute(
        db,
      );
    return id;
  }

  let first = '';
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_drill'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'drill_api',
        name: 'drill_api',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    menuVersionId = (await menus.publish(location)).id;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'drill_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);

    first = await order({
      date: '2026-11-27',
      number: 1,
      sent: '2026-11-28T02:00:00.000Z',
      cents: 3000,
      by: 'manager',
    });
    await order({
      date: '2026-11-27',
      number: 2,
      sent: '2026-11-28T02:30:00.000Z',
      cents: 2000,
      channel: 'PHONE',
      type: 'DELIVERY',
      by: 'cashier',
    });
    await order({
      date: '2025-11-28',
      number: 1,
      sent: '2025-11-29T02:00:00.000Z',
      cents: 4000,
      by: 'manager',
    });
    await order({
      date: '2026-11-26',
      number: 1,
      sent: '2026-11-27T02:00:00.000Z',
      cents: 1000,
      by: 'manager',
    });
    await order({
      date: '2026-11-20',
      number: 1,
      sent: '2026-11-21T02:00:00.000Z',
      cents: 3000,
      by: 'manager',
    });
    await order({
      date: '2026-11-06',
      number: 1,
      sent: '2026-11-07T02:00:00.000Z',
      cents: 2100,
      by: 'manager',
    });
    await db
      .insertInto('customers')
      .values({ id: customer, location_id: location, name: 'Dana Quill' })
      .execute();
    await sql`UPDATE orders SET customer_id = ${customer} WHERE id = ${first}`.execute(db);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const friday = 'from=2026-11-27&to=2026-11-27';

  it('lists the orders behind a figure, newest first, with no customer on them', async () => {
    const res = await get(`/v1/reports/orders?${friday}`);
    expect(res.statusCode, res.body).toBe(200);
    const r = ReportDrillSchema.parse(res.json());
    expect(r.rows.map((x) => x.displayNumber)).toEqual([2, 1]);
    expect(r.total).toBe(2);
    expect(r.totals).toEqual({ netCents: 5000, refundCents: 0, netAfterRefundsCents: 5000 });
    expect(r.rows[1]).toMatchObject({
      orderId: first,
      channel: 'COUNTER',
      takenBy: { kind: 'EMPLOYEE' },
      netCents: 3000,
    });
    expect(res.body).not.toMatch(/Dana|Quill/);
    expect(res.body).not.toMatch(/"[a-z]*(customer|phone|address|note)[a-z]*":/i);
  });

  it('narrows by the filters in the query', async () => {
    const one = async (query: string) =>
      ReportDrillSchema.parse((await get(`/v1/reports/orders?${friday}&${query}`)).json());
    expect((await one('channel=PHONE')).rows.map((x) => x.displayNumber)).toEqual([2]);
    expect((await one('type=PICKUP')).rows.map((x) => x.displayNumber)).toEqual([1]);
    expect((await one('hour=18')).total).toBe(2);
    expect((await one('hour=2')).total).toBe(0);
    expect((await one(`employee=${staff.cashier.employeeId}`)).total).toBe(1);
    expect((await one('item=pizza_combination')).total).toBe(2);
    expect((await one(`order=${first}`)).total).toBe(1);
    const week = ReportDrillSchema.parse(
      (await get('/v1/reports/orders?from=2026-11-21&to=2026-11-27&date=2026-11-26')).json(),
    );
    expect(week.rows.map((x) => x.netCents)).toEqual([1000]);
  });

  it('is for managers, at most 366 days, and refuses a bad filter', async () => {
    expect((await get(`/v1/reports/orders?${friday}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/orders?${friday}`, 'nobody')).statusCode).toBe(401);
    expect((await get('/v1/reports/orders?from=2026-11-28&to=2026-11-27')).statusCode).toBe(400);
    expect((await get('/v1/reports/orders?from=2025-11-01&to=2026-11-27')).statusCode).toBe(400);
    expect((await get('/v1/reports/orders?from=2026-11-27')).statusCode).toBe(400);
    expect((await get(`/v1/reports/orders?${friday}&date=2026-11-26`)).statusCode).toBe(400);
    expect((await get(`/v1/reports/orders?${friday}&hour=24`)).statusCode).toBe(400);
    expect((await get(`/v1/reports/orders?${friday}&channel=FAX`)).statusCode).toBe(400);
    expect((await get(`/v1/reports/orders?${friday}&customer=Dana`)).statusCode).toBe(400);
    expect((await get(`/v1/reports/orders?${friday}&employee=someone`)).statusCode).toBe(400);
  });

  it('compares the summary and the trend as the query asks', async () => {
    const summary = async (compare?: string) => {
      const res = await get(
        `/v1/reports/summary?${friday}${compare === undefined ? '' : `&compare=${compare}`}`,
      );
      expect(res.statusCode, res.body).toBe(200);
      return SummaryReportSchema.parse(res.json());
    };
    // The day before by default (Thursday's 10.00).
    expect((await summary()).figures.netCents).toMatchObject({ now: 5000, before: 1000 });
    expect((await summary()).compare?.mode).toBe('previous');
    // Last year's Friday (40.00, one order).
    const year = await summary('lastYear');
    expect(year.previous).toEqual({ from: '2025-11-28', to: '2025-11-28' });
    expect(year.figures.netCents).toEqual({
      now: 5000,
      before: 4000,
      change: 1000,
      changeBps: 2500,
    });
    // The Fridays of the 4 weeks before: 30.00 and 21.00 (two shut): 25.50, 1.0 order a week.
    const weeks = await summary('weekday4');
    expect(weeks.compare?.used).toBe(2);
    expect(weeks.figures.netCents).toEqual({
      now: 5000,
      before: 2550,
      change: 2450,
      changeBps: 9608,
    });
    expect(weeks.figures.orders).toMatchObject({ now: 2, before: 1, beforeTenths: 10 });
    expect((await get(`/v1/reports/summary?${friday}&compare=lastMonth`)).statusCode).toBe(400);

    const trend = TrendReportSchema.parse(
      (await get(`/v1/reports/trend?${friday}&compare=lastYear`)).json(),
    );
    expect(trend.previous.days.map((d) => [d.date, d.netCents])).toEqual([['2025-11-28', 4000]]);
    expect((await get(`/v1/reports/trend?${friday}&compare=weekday4`, 'cashier')).statusCode).toBe(
      403,
    );
    // The CSV follows the same comparison.
    const csv = await get(`/v1/reports/trend/days.csv?${friday}&compare=lastYear`);
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain('2025-11-28');
  });
});
