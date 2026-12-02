import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  LaborReportSchema,
  PayRatesSchema,
  type LaborReport,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  CASSIDYS_SPECIALTY,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T09: pay rates (the owner only) and labor % (managers). One workweek, Sunday
 * 2026-11-08 to Saturday the 14th, in Watsonville (PST, UTC−8): the cashier works 8 hours
 * Sunday to Thursday and 4 on Friday (all weekly overtime: 40 regular hours are used up), and
 * a manager works 4 hours on Monday with no pay rate. Every figure is worked out by hand.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('pay rates and labor % (M9-T09)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 2026-11-09, 10:00 AM: Monday's sales.
  const clock = fakeClock('2026-11-09T18:00:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const as = (
    who: 'owner' | 'manager' | 'cashier',
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `lab-${String(++n)}` },
      ...(payload === undefined ? {} : { payload }),
    });
  const labor = async (from: string, to = from): Promise<LaborReport> => {
    const res = await as('owner', 'GET', `/v1/reports/labor?from=${from}&to=${to}`);
    expect(res.statusCode).toBe(200);
    return LaborReportSchema.parse(res.json());
  };
  /** A shift on a local date: 10:00 AM to `endLocal`, with a 30-minute meal at 1 PM if long. */
  const shift = (employeeId: string, date: string, startUtc: string, endUtc: string) => ({
    employeeId,
    clockInAt: `${date}T${startUtc}:00.000Z`,
    clockOutAt: endUtc,
    breaks: [] as object[],
    reason: 'Test week',
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_labor'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'labor_api',
        name: 'Labor API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'labor_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Monday's sales: five Large Combinations, sent.
    const created = await as('manager', 'POST', '/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'pizza_combination', variantId: 'large', quantity: 5, modifiers: [] }],
        couponCodes: [],
      },
    });
    const o = created.json<OrderSnapshot>();
    const sent = await as('manager', 'POST', `/v1/orders/${o.id}/submit`, {
      expectedRevision: o.revision,
    });
    expect(sent.statusCode).toBe(200);

    // Saturday evening: the week's shifts, entered by the manager.
    clock.set('2026-11-15T03:00:00Z');
    staff = await refreshLogins(app, staff);
    const cashier = staff.cashier.employeeId;
    for (const [date, next] of [
      ['2026-11-08', '2026-11-09'],
      ['2026-11-09', '2026-11-10'],
      ['2026-11-10', '2026-11-11'],
      ['2026-11-11', '2026-11-12'],
      ['2026-11-12', '2026-11-13'],
    ] as const) {
      // 10:00 AM to 6:30 PM with a 30-minute meal at 1 PM: 8 hours.
      const res = await as('manager', 'POST', '/v1/time-clock/shifts', {
        ...shift(cashier, date, '18:00', `${next}T02:30:00.000Z`),
        breaks: [
          {
            kind: 'MEAL',
            startAt: `${date}T21:00:00.000Z`,
            endAt: `${date}T21:30:00.000Z`,
          },
        ],
      });
      expect(res.statusCode).toBe(201);
    }
    // Friday 10 AM to 2 PM: 4 hours, all weekly overtime.
    expect(
      (
        await as(
          'manager',
          'POST',
          '/v1/time-clock/shifts',
          shift(cashier, '2026-11-13', '18:00', '2026-11-13T22:00:00.000Z'),
        )
      ).statusCode,
    ).toBe(201);
    // The manager, Monday 4 PM to 8 PM, has no pay rate.
    expect(
      (
        await as(
          'manager',
          'POST',
          '/v1/time-clock/shifts',
          shift(staff.manager.employeeId, '2026-11-10', '00:00', '2026-11-10T04:00:00.000Z'),
        )
      ).statusCode,
    ).toBe(201);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('lets only the owner see and set pay rates; the newest entry for a date wins', async () => {
    const cashier = staff.cashier.employeeId;
    const add = (hourlyCents: number, effectiveFrom: string, reason: string) =>
      as('owner', 'POST', `/v1/staff/${cashier}/pay-rates`, { hourlyCents, effectiveFrom, reason });
    expect((await add(1800, '2026-11-01', 'Starting rate')).statusCode).toBe(201);
    expect((await add(1900, '2026-11-12', 'Raise')).statusCode).toBe(201);
    expect((await add(2000, '2026-11-12', 'Raise was $20, typo')).statusCode).toBe(201);

    const res = await as('owner', 'GET', '/v1/staff/pay-rates');
    expect(res.statusCode).toBe(200);
    const rates = PayRatesSchema.parse(res.json());
    const row = rates.employees.find((e) => e.employee.id === cashier);
    expect(row?.currentCents).toBe(2000);
    expect(row?.history.map((h) => [h.hourlyCents, h.effectiveFrom, h.setBy])).toEqual([
      [2000, '2026-11-12', 'Owner'],
      [1900, '2026-11-12', 'Owner'],
      [1800, '2026-11-01', 'Owner'],
    ]);

    // Managers and cashiers can neither see nor set rates.
    expect((await as('manager', 'GET', '/v1/staff/pay-rates')).statusCode).toBe(403);
    expect(
      (
        await as('manager', 'POST', `/v1/staff/${cashier}/pay-rates`, {
          hourlyCents: 5000,
          effectiveFrom: '2026-11-01',
          reason: 'x',
        })
      ).statusCode,
    ).toBe(403);
    expect((await as('cashier', 'GET', '/v1/staff/pay-rates')).statusCode).toBe(403);
    // Unknown people and bad input are refused.
    expect(
      (
        await as('owner', 'POST', `/v1/staff/${systemIdGen.next()}/pay-rates`, {
          hourlyCents: 1800,
          effectiveFrom: '2026-11-01',
          reason: 'x',
        })
      ).statusCode,
    ).toBe(404);
    expect((await add(-1, '2026-11-01', 'x')).statusCode).toBe(400);
    expect((await add(1800, '2026-11-01', '')).statusCode).toBe(400);
    // More than $1,000.00 an hour, or a date the database cannot hold, is a clear 400.
    expect((await add(100_001, '2026-11-01', 'x')).statusCode).toBe(400);
    expect((await add(1800, '0000-01-01', 'x')).statusCode).toBe(400);
  });

  it('costs Monday at the rate then, counts hours with no rate apart, against net sales', async () => {
    const r = await labor('2026-11-09');
    const net = 5 * CASSIDYS_SPECIALTY.large; // 171.45
    // Cashier: 8 h at $18.00 = 144.00. Manager: 4 h, no rate.
    expect(r.days).toEqual([
      {
        date: '2026-11-09',
        workedMinutes: 480 + 240,
        laborCents: 14_400,
        netSalesCents: net,
        laborBps: 8399, // 144.00 / 171.45 = 83.99 %
        unpricedMinutes: 240,
        missingRates: ['Manager'],
      },
    ]);
    expect(r.openShifts).toEqual([]);
  });

  it('uses the corrected raise from Thursday, and weekly overtime from the whole week', async () => {
    const r = await labor('2026-11-12', '2026-11-13');
    expect(r.days.map((d) => [d.date, d.workedMinutes, d.laborCents, d.laborBps])).toEqual([
      // Thursday: 8 h at $20.00 = 160.00 (the $19.00 entry was a typo). No sales.
      ['2026-11-12', 480, 16_000, null],
      // Friday: 40 regular hours are used up Sunday to Thursday, so all 4 h are overtime:
      // 4 × $20.00 × 1.5 = 120.00.
      ['2026-11-13', 240, 12_000, null],
    ]);
    expect(r.totals).toMatchObject({ workedMinutes: 720, laborCents: 28_000, laborBps: null });
  });

  it('adds up a range of several weeks the same as its weeks one by one', async () => {
    const whole = await labor('2026-11-01', '2026-11-21');
    expect(whole.days).toHaveLength(21);
    const week = await labor('2026-11-08', '2026-11-14');
    // The cashier's week: 5 × 8 h with the raise from Thursday, Friday all overtime.
    expect(week.totals.laborCents).toBe(14_400 * 4 + 16_000 + 12_000);
    expect(whole.totals.laborCents).toBe(week.totals.laborCents);
  });

  it('names whoever is still clocked in, since their time is counted up to now', async () => {
    // Sunday 2026-11-15, 10:00 AM: the cashier clocks in and does not clock out.
    clock.set('2026-11-15T18:00:00Z');
    staff = await refreshLogins(app, staff);
    const punch = await app.inject({
      method: 'POST',
      url: '/v1/time-clock/punch',
      headers: { 'x-device-token': staff.deviceToken, 'idempotency-key': systemIdGen.next() },
      payload: { pin: PINS.cashier, action: 'CLOCK_IN' },
    });
    expect(punch.statusCode).toBe(200);
    clock.set('2026-11-15T21:00:00Z'); // 1:00 PM
    staff = await refreshLogins(app, staff);
    const r = await labor('2026-11-15');
    expect(r.openShifts).toEqual([{ name: 'Cashier', since: '2026-11-15T18:00:00.000Z' }]);
    // Three hours so far at $20.00.
    expect(r.days[0]).toMatchObject({ workedMinutes: 180, laborCents: 6000 });
  });

  it('is the owner’s: managers and cashiers cannot see labor dollars (Q-45)', async () => {
    for (const who of ['manager', 'cashier'] as const)
      expect(
        (await as(who, 'GET', '/v1/reports/labor?from=2026-11-09&to=2026-11-09')).statusCode,
      ).toBe(403);
  });
});
