import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DispatchPlanResponseSchema,
  DriverAssignmentSchema,
  DriverRosterSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  StaffStore,
  MenuStore,
  OrderStore,
  DriverShiftStore,
  TimeClockStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';
import { readyDriver } from './helpers/ready-driver';

/**
 * Q-82 (owner, 2026-11-22) over HTTP: a driver leaves only clocked in and with a cash bank.
 * The refusal has its own code and says what to do; the board, the roster and the phone say
 * what is missing before anybody presses anything.
 */
const base = testDatabaseBaseUrl();
interface ErrorBody {
  error: { code: string; message: string };
}

describe.skipIf(!base)('a driver leaves only clocked in and with a bank (API)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, location: string, menuId: string;
  const clock = fakeClock('2026-11-22T19:00:00Z');
  let pin = 7100;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_readiness'),
    });
    await resetAndMigrate(db);
    location = systemIdGen.next();
    const slug = `ready_${location.slice(-12).replaceAll('-', '')}`;
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug,
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ routeSuggestions: { shop: { latitude: 0, longitude: 0 } } }),
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: slug }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const actor = () => ({ deviceId: staff.deviceId, employeeId: staff.owner.employeeId });
  async function driver(name: string) {
    const employeeId = systemIdGen.next(),
      shiftId = systemIdGen.next(),
      code = String(++pin);
    await new StaffStore(db).createEmployee({
      id: employeeId,
      locationId: location,
      displayName: name,
      roleId: 'DRIVER',
      pinHash: await hashPin(code),
      now: clock.now(),
    });
    const headers = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, code, employeeId)).token,
      staff.deviceToken,
    );
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
      { actor: actor(), key: systemIdGen.next(), canManage: true },
    );
    clock.advanceSeconds(1);
    return { employeeId, shiftId, headers };
  }
  async function readyOrder(): Promise<OrderSnapshot> {
    const at = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-22',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: at,
      submittedAt: at,
      createdBy: actor(),
      createdAt: at,
      updatedAt: at,
      customer: null,
      delivery: {
        menuVersionId: menuId,
        checkedAt: at,
        eligibility: { status: 'OUTSIDE' },
        notices: [],
        location: {
          status: 'MATCH',
          coordinates: { latitude: 0.009, longitude: 0 },
          precision: 'ROOFTOP',
          provider: 'synthetic',
          lookedUpAt: at,
          freshUntil: '2027-11-22T19:00:00.000Z',
          source: 'CACHE',
          stale: false,
        },
      },
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 0,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 0,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor: actor(),
      occurredAt: clock.now(),
    });
    return snapshot;
  }
  const get = (path: string, headers: Record<string, string> = staff.manager.headers) =>
    app.inject({ method: 'GET', url: `/v1${path}`, headers });
  const post = (path: string, body: object, headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: `/v1${path}`,
      headers: { ...headers, 'idempotency-key': systemIdGen.next() },
      payload: body,
    });
  const depart = (shiftId: string, order: OrderSnapshot) =>
    post(
      '/dispatch/commands',
      {
        type: 'DEPART',
        runId: systemIdGen.next(),
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId: order.id, expectedRevision: order.revision }],
      },
      staff.manager.headers,
    );
  const plan = async () => {
    const response = await get('/dispatch/plan');
    expect(response.statusCode, response.body).toBe(200);
    const body = DispatchPlanResponseSchema.parse(response.json());
    if (body.status !== 'OK') throw new Error(body.status);
    return body;
  };

  it('refuses a departure with its own code and the fix, and every screen says what is missing', async () => {
    const d = await driver('Quinn Synthetic');
    const order = await readyOrder();
    // Before anything is pressed: the roster, the board and the phone say what is missing.
    const roster = DriverRosterSchema.parse((await get('/drivers/roster')).json());
    expect(roster.drivers.find((r) => r.employeeId === d.employeeId)).toMatchObject({
      clockedIn: false,
      shift: { id: d.shiftId, bankIssued: false },
    });
    await post('/dispatch/plan-commands', { type: 'REPLAN' }, staff.manager.headers);
    let board = await plan();
    expect(board.runs).toEqual([]);
    expect(board.drivers.find((r) => r.shiftId === d.shiftId)).toMatchObject({
      state: 'UNAVAILABLE',
      needs: ['CLOCK_IN', 'CASH_BANK'],
    });
    expect(board.waiting.find((w) => w.order.id === order.id)?.reason).toBe('NO_DRIVER');
    const mine = DriverAssignmentSchema.parse((await get('/dispatch/mine', d.headers)).json());
    expect(mine).toMatchObject({ active: null, next: null, line: null });
    expect(mine.needs).toEqual(['CLOCK_IN', 'CASH_BANK']);

    let refused = await depart(d.shiftId, order);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<ErrorBody>().error).toMatchObject({
      code: 'DRIVER_NOT_CLOCKED_IN',
      message: 'Quinn Synthetic is not clocked in. Clock in first.',
    });
    await readyDriver(db, {
      locationId: location,
      shiftId: d.shiftId,
      employeeId: d.employeeId,
      clock,
      bankCents: null,
    });
    refused = await depart(d.shiftId, order);
    expect(refused.statusCode).toBe(409);
    expect(refused.json<ErrorBody>().error).toMatchObject({
      code: 'DRIVER_BANK_NOT_ISSUED',
      message: 'Give Quinn Synthetic their cash bank first (Drivers, Quinn Synthetic, Issue bank).',
    });
    board = await plan();
    expect(board.drivers.find((r) => r.shiftId === d.shiftId)?.needs).toEqual(['CASH_BANK']);

    // The bank is issued: the roster shows it, the planner gives the run, the phone starts it.
    await readyDriver(db, {
      locationId: location,
      shiftId: d.shiftId,
      employeeId: d.employeeId,
      clock,
    });
    const after = DriverRosterSchema.parse((await get('/drivers/roster')).json());
    expect(after.drivers.find((r) => r.employeeId === d.employeeId)).toMatchObject({
      clockedIn: true,
      shift: { bankIssued: true },
    });
    await post('/dispatch/plan-commands', { type: 'REPLAN' }, staff.manager.headers);
    board = await plan();
    const run = board.runs.find((r) => r.shiftId === d.shiftId);
    expect(run?.stops.map((s) => s.order.id)).toEqual([order.id]);
    expect(board.drivers.find((r) => r.shiftId === d.shiftId)?.needs).toBeUndefined();
    const started = await post(
      '/dispatch/plan-commands',
      {
        type: 'START',
        shiftId: d.shiftId,
        expectedVersion: run?.version ?? 0,
        runId: systemIdGen.next(),
        foodInHand: false,
      },
      d.headers,
    );
    expect(started.statusCode, started.body).toBe(200);
  });

  it('the phone’s Start is refused with the real reason when the driver clocked out meanwhile', async () => {
    const d = await driver('Remy Synthetic');
    await readyDriver(db, {
      locationId: location,
      shiftId: d.shiftId,
      employeeId: d.employeeId,
      clock,
    });
    const order = await readyOrder();
    await post('/dispatch/plan-commands', { type: 'REPLAN' }, staff.manager.headers);
    const run = (await plan()).runs.find((r) => r.shiftId === d.shiftId);
    expect(run).toBeDefined();
    clock.advanceSeconds(30);
    await new TimeClockStore(db).punch({
      locationId: location,
      employeeId: d.employeeId,
      deviceId: null,
      action: 'CLOCK_OUT',
      now: clock.now(),
      newId: () => systemIdGen.next(),
    });
    const refused = await post(
      '/dispatch/plan-commands',
      {
        type: 'START',
        shiftId: d.shiftId,
        expectedVersion: run?.version ?? 0,
        runId: systemIdGen.next(),
        foodInHand: false,
      },
      d.headers,
    );
    expect(refused.statusCode).toBe(409);
    expect(refused.json<ErrorBody>().error).toMatchObject({
      code: 'DRIVER_NOT_CLOCKED_IN',
      message: 'Remy Synthetic is not clocked in. Clock in first.',
    });
    // The order is still waiting, untouched.
    const board = await plan();
    expect(board.waiting.map((w) => w.order.id)).toContain(order.id);
  });

  it('a $0 bank issued over HTTP counts: the driver may then leave', async () => {
    const d = await driver('Uma Synthetic');
    await readyDriver(db, {
      locationId: location,
      shiftId: d.shiftId,
      employeeId: d.employeeId,
      clock,
      bankCents: null,
    });
    const drawerId = systemIdGen.next();
    const drawer = await post(
      '/cash/commands',
      { type: 'CREATE_DRAWER', drawerId, name: `No cash ${drawerId}`, openingCents: 0 },
      staff.manager.headers,
    );
    expect(drawer.statusCode, drawer.body).toBe(200);
    const bank = await post(
      '/cash/commands',
      {
        type: 'ISSUE_BANK',
        shiftId: d.shiftId,
        expectedVersion: 0,
        drawerId,
        amountCents: 0,
        reason: 'Sent out with no cash',
      },
      staff.manager.headers,
    );
    expect(bank.statusCode, bank.body).toBe(200);
    const left = await depart(d.shiftId, await readyOrder());
    expect(left.statusCode, left.body).toBe(200);
  });
});
