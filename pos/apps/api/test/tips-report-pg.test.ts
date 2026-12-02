import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DailyClosePreviewSchema, TipsReportSchema, type OrderSnapshot } from '@cassidys/contracts';
import {
  CashStore,
  ConfirmedCardStore,
  createDb,
  DriverShiftStore,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
const DAY = '2026-11-10';
const WRITES = [
  'payments',
  'journal_transactions',
  'journal_postings',
  'money_commands',
  'driver_cash_movements',
  'driver_tip_allocations',
  'business_days',
  'audit_logs',
  'outbox_events',
  'idempotency_keys',
] as const;

describe.skipIf(!base)('tips by employee API (M6-T12d)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, location: string;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_tips'),
    });
    await resetAndMigrate(db);
  });
  beforeEach(async () => {
    location = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Synthetic tips API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menu.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, CARD_PAYMENTS: 'off' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(async () => {
    await db.destroy();
  });
  const get = (url: string, who: 'manager' | 'cashier' | 'owner' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of WRITES)
      out[table] = Number(
        (
          await db
            .selectFrom(table)
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      );
    return out;
  };

  /** A driver declares $6.00 cash tips; a delivery paid by card carries a $4.00 tip. */
  async function tips() {
    const actor = { employeeId: staff.manager.employeeId, deviceId: staff.deviceId };
    const driverId = systemIdGen.next(),
      shiftId = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id: driverId,
        location_id: location,
        display_name: 'Dana',
        role_id: 'DRIVER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driverId, bankCents: 0 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    await new CashStore(db, clock, systemIdGen).execute(
      location,
      { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 0, amountCents: 600 },
      { actor: { ...actor, employeeId: driverId }, key: systemIdGen.next(), canManage: false },
    );
    const menuVersionId = (
      await db
        .selectFrom('menu_versions')
        .select('id')
        .where('location_id', '=', location)
        .executeTakeFirstOrThrow()
    ).id;
    const order: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: DAY,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId,
      pricedAt: clock.nowIso(),
      submittedAt: clock.nowIso(),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      quote: {
        ok: true,
        menuVersionId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 2500,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 2500,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot: order,
      actor,
      occurredAt: clock.now(),
      events: [
        {
          type: 'OrderDrafted',
          channel: order.channel,
          fulfillment: order.fulfillment,
          cart: order.cart,
        },
      ],
    });
    await new ConfirmedCardStore(db, clock, systemIdGen).record(
      location,
      {
        status: 'CAPTURED',
        orderId: order.id,
        expectedRevision: 1,
        providerAccountId: 'synthetic-account',
        providerRef: systemIdGen.next(),
        amountCents: 2500,
        tipCents: 400,
        capturedAt: clock.nowIso(),
      },
      { actor },
    );
    return { driverId };
  }

  it('needs report access, like the daily close', async () => {
    expect(
      (await app.inject({ method: 'GET', url: `/v1/reports/tips?date=${DAY}` })).statusCode,
    ).toBe(401);
    const cashier = await get(`/v1/reports/tips?date=${DAY}`, 'cashier');
    expect(cashier.statusCode).toBe(403);
    expect((await get(`/v1/reports/daily-close?date=${DAY}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/tips?date=${DAY}`)).statusCode).toBe(200);
    expect((await get(`/v1/reports/tips?date=${DAY}`, 'owner')).statusCode).toBe(200);
  });

  it('answers with the recorded tips, agrees with the daily close and writes nothing', async () => {
    const { driverId } = await tips();
    const before = await counts();
    const res = await get(`/v1/reports/tips?date=${DAY}`);
    expect(res.statusCode, res.body).toBe(200);
    const report = TipsReportSchema.parse(res.json());
    expect(report.employees).toEqual([
      {
        employeeId: driverId,
        displayName: 'Dana',
        cashTipsDeclaredCents: 600,
        cardTipsCents: 0,
        tipsCents: 600,
        cardTipsPaidCents: 0,
        cardTipsOwedCents: 0,
      },
    ]);
    // The card tip is recorded but no delivery has given it to a driver yet.
    expect(report.unassignedCardTipsCents).toBe(400);
    const close = DailyClosePreviewSchema.parse(
      (await get(`/v1/reports/daily-close?date=${DAY}`)).json(),
    );
    const t = close.totals.tenders;
    expect(t.cash.tipCents + t.credit.tipCents + t.online.tipCents + t.otherCard.tipCents).toBe(
      report.totals.cardTipsCents + report.unassignedCardTipsCents,
    );
    expect(close.totals.register.cardTipsPaidCents).toBe(report.totals.cardTipsPaidCents);
    // No customer data: only the employee's display name and cents leave the hub.
    expect(res.body).not.toMatch(/customer|phone|address/i);
    expect((await get('/v1/reports/tips')).statusCode).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it('refuses a malformed or future date', async () => {
    const bad = await get('/v1/reports/tips?date=11-10-2026');
    expect(bad.statusCode).toBe(400);
    const extra = await get(`/v1/reports/tips?date=${DAY}&employee=x`);
    expect(extra.statusCode).toBe(400);
    const future = await get('/v1/reports/tips?date=2026-11-12');
    expect(future.statusCode).toBe(400);
    expect(future.json()).toMatchObject({ error: { code: 'DAILY_CLOSE_FUTURE_DAY' } });
  });
});
