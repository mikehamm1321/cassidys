import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DispatchBoardSchema,
  DispatchRunDetailSchema,
  DriverShiftSchema,
  type DispatchCommand,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  newToken,
  tokenHash,
  StaffStore,
  MenuStore,
  OrderStore,
  CashStore,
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
import {
  loginWithPin,
  refreshLogins,
  seedStaff,
  staffHeaders,
  type StaffFixture,
} from './helpers/staff';
import { readyDriver } from './helpers/ready-driver';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('M5-T12 eight-hour operational shift with three drivers', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const location = systemIdGen.next(),
    station = systemIdGen.next();
  const clock = fakeClock('2026-11-08T12:00:00Z');
  const drivers: {
    id: string;
    shift: string;
    pin: string;
    deviceToken: string;
    headers: Record<string, string>;
    bank: number;
  }[] = [];
  const snapshots = new Map<string, OrderSnapshot>();
  const drawerId = systemIdGen.next();
  const money = () => new CashStore(db, clock, systemIdGen);
  const cashContext = () => ({
    actor: { employeeId: staff.owner.employeeId, deviceId: staff.deviceId },
    key: systemIdGen.next(),
    canManage: true,
  });
  const startHub = async () => {
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'delivery_shift' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
  };
  const get = async (path: string, headers = staff.owner.headers) =>
    app.inject({ method: 'GET', url: `/v1${path}`, headers });
  const post = (
    path: string,
    payload: object,
    headers = staff.owner.headers,
    key: string = systemIdGen.next(),
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1${path}`,
      headers: { ...headers, 'idempotency-key': key },
      payload,
    });
  const okPost = async <T>(
    path: string,
    payload: object,
    headers = staff.owner.headers,
    status = 200,
  ) => {
    const result = await post(path, payload, headers);
    expect(result.statusCode, result.body).toBe(status);
    return result.json<T>();
  };
  const relogin = async () => {
    staff = await refreshLogins(app, staff);
    for (const driver of drivers)
      driver.headers = staffHeaders(
        (await loginWithPin(app, driver.deviceToken, driver.pin, driver.id)).token,
        driver.deviceToken,
      );
  };
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_delivery_shift'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'delivery_shift',
        name: 'Synthetic shift',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(location);
    menu.hours = {};
    menu.delivery = {
      zones: [
        {
          id: 'synthetic_zip',
          name: 'Synthetic zone',
          feeCents: 300,
          minimumSubtotalCents: 0,
          shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
          active: true,
        },
      ],
      feeTaxable: false,
    };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: location,
        name: 'Synthetic KDS',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: location,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    await startHub();
    staff = await seedStaff(db, app, location, clock.now());
    await money().execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Synthetic shift drawer', openingCents: 10000 },
      cashContext(),
    );
    const employees = new StaffStore(db);
    for (const [index, bank] of [2005, 3000, 0].entries()) {
      const id = systemIdGen.next(),
        deviceToken = newToken(),
        pin = String(4567 + index),
        shift = systemIdGen.next();
      await employees.createEmployee({
        id,
        locationId: location,
        displayName: `Synthetic driver ${index + 1}`,
        roleId: 'DRIVER',
        pinHash: await hashPin(pin),
        now: clock.now(),
      });
      await employees.registerDevice({
        id: systemIdGen.next(),
        locationId: location,
        kind: 'DISPATCH',
        name: `Synthetic phone ${index + 1}`,
        tokenHash: tokenHash(deviceToken),
        now: clock.now(),
      });
      drivers.push({
        id,
        pin,
        deviceToken,
        shift,
        bank,
        headers: staffHeaders((await loginWithPin(app, deviceToken, pin, id)).token, deviceToken),
      });
      await okPost(
        '/driver-shifts/commands',
        { type: 'OPEN', shiftId: shift, employeeId: id, bankCents: bank },
        drivers[index]!.headers,
      );
      // Q-82: a driver leaves only clocked in (and with the bank issued below).
      await readyDriver(db, {
        locationId: location,
        shiftId: shift,
        employeeId: id,
        clock,
        bankCents: null,
      });
      // Q-82: a $0 bank is recorded too (driver 3 goes out with no cash).
      await money().execute(
        location,
        {
          type: 'ISSUE_BANK',
          shiftId: shift,
          expectedVersion: 0,
          drawerId,
          amountCents: bank,
          reason: 'Actual synthetic starting bank',
        },
        cashContext(),
      );
    }
  }, 20000);
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  async function makeReady(index: number) {
    const addressId = systemIdGen.next();
    const customer = await okPost<{ customerId: string; version: number }>(
      '/customers',
      {
        id: systemIdGen.next(),
        details: {
          name: `Synthetic shift guest ${index}`,
          notes: 'Private fixture note',
          flags: [],
          phones: [],
          addresses: [
            {
              id: addressId,
              label: 'Test',
              line1: `${index} Synthetic Street`,
              line2: '',
              city: 'Test',
              region: 'CA',
              postalCode: '95076',
              country: 'US',
              instructions: 'Synthetic only',
              primary: true,
            },
          ],
        },
      },
      staff.cashier.headers,
      201,
    );
    let order = await okPost<OrderSnapshot>(
      '/orders',
      {
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY' },
        cart: {
          lines: [
            {
              lineId: systemIdGen.next(),
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
        },
      },
      staff.cashier.headers,
      201,
    );
    order = await okPost<OrderSnapshot>(
      `/orders/${order.id}/revise`,
      {
        expectedRevision: order.revision,
        events: [
          {
            type: 'CustomerSelected',
            selection: {
              customerId: customer.customerId,
              customerVersion: customer.version,
              addressId,
            },
          },
        ],
      },
      staff.cashier.headers,
    );
    expect(order.quote).toMatchObject({
      ok: true,
      subtotalCents: 1599,
      feeCents: 300,
      totalCents: 1899,
    });
    order = await okPost<OrderSnapshot>(
      `/orders/${order.id}/submit`,
      { expectedRevision: order.revision },
      staff.cashier.headers,
    );
    for (const action of ['FIRE', 'READY'])
      order = await okPost<OrderSnapshot>(`/orders/${order.id}/fulfillment`, {
        expectedRevision: order.revision,
        action,
      });
    expect(order.fulfillmentStatus).toBe('READY');
    snapshots.set(order.id, order);
    return order;
  }
  it('keeps every assignment, retry, delivery, bank and event consistent through two rush waves and restart', async () => {
    const completedRuns: string[] = [];
    for (let wave = 0; wave < 2; wave++) {
      if (wave) {
        clock.set('2026-11-08T16:00:00Z');
        await relogin();
      }
      const ready: OrderSnapshot[] = [];
      for (let index = 0; index < 9; index++) ready.push(await makeReady(wave * 9 + index + 1));
      expect(
        DispatchBoardSchema.parse((await get('/dispatch/board')).json()).readyOrders,
      ).toHaveLength(9);
      const depart = (driverIndex: number, selection: OrderSnapshot[]): DispatchCommand => ({
        type: 'DEPART',
        runId: systemIdGen.next(),
        shiftId: drivers[driverIndex]!.shift,
        expectedShiftVersion: 1,
        stops: selection.map((order) => ({ orderId: order.id, expectedRevision: order.revision })),
      });
      const firstCommands = [depart(0, ready.slice(0, 3)), depart(1, ready.slice(0, 3))];
      const departureKeys = [systemIdGen.next(), systemIdGen.next()];
      const race = await Promise.all(
        firstCommands.map((command, index) =>
          post('/dispatch/commands', command, staff.owner.headers, departureKeys[index]),
        ),
      );
      expect(race.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      const winner = race.findIndex((response) => response.statusCode === 200),
        other = 1 - winner;
      const runs = [
        { driver: winner, command: firstCommands[winner]! },
        { driver: other, command: depart(other, ready.slice(3, 6)) },
        { driver: 2, command: depart(2, ready.slice(6, 9)) },
      ];
      for (const run of runs.slice(1)) await okPost('/dispatch/commands', run.command);
      const board = DispatchBoardSchema.parse((await get('/dispatch/board')).json());
      expect(board.readyOrders).toEqual([]);
      expect(board.runs).toHaveLength(3);
      expect(
        new Set(board.runs.flatMap((entry) => entry.run.stops.map((stop) => stop.orderId))).size,
      ).toBe(9);
      const active = await db
        .selectFrom('delivery_run_stops')
        .select('order_id')
        .where('active', '=', true)
        .execute();
      expect(active).toHaveLength(9);
      expect(new Set(active.map((entry) => entry.order_id)).size).toBe(9);
      for (const run of runs) {
        const driver = drivers[run.driver]!;
        expect(
          (
            await post(
              '/driver-shifts/commands',
              { type: 'CLOSE', shiftId: driver.shift, expectedVersion: 1 },
              driver.headers,
            )
          ).statusCode,
        ).toBe(409);
        expect(
          (
            await post(
              '/dispatch/commands',
              { type: 'RETURN', runId: run.command.runId, expectedVersion: 1 },
              driver.headers,
            )
          ).statusCode,
        ).toBe(409);
        expect(
          (await get(`/dispatch/runs/${run.command.runId}`, drivers[(run.driver + 1) % 3]!.headers))
            .statusCode,
        ).toBe(404);
      }
      // A real service reconstruction keeps the same durable state and staff sessions.
      await db.deleteFrom('idempotency_keys').where('key', '=', departureKeys[winner]!).execute();
      await app.close();
      await startHub();
      const replayedDeparture = await post(
        '/dispatch/commands',
        firstCommands[winner]!,
        staff.owner.headers,
        departureKeys[winner],
      );
      expect(replayedDeparture.statusCode, replayedDeparture.body).toBe(200);
      expect(replayedDeparture.json()).toEqual(race[winner]!.json());
      expect((await get('/dispatch/mine', drivers[winner]!.headers)).statusCode).toBe(200);
      clock.advanceMinutes(10);
      // A driver on the driver phone stays signed in through 15 idle minutes (owner,
      // 2026-11-14; the expiry itself is proved in driver-phone-session-pg.test.ts). The
      // shop terminal's sessions did idle out in these ten minutes.
      expect((await get('/dispatch/mine', drivers[0]!.headers)).statusCode).toBe(200);
      expect((await get('/dispatch/board', staff.owner.headers)).statusCode).toBe(401);
      await relogin();
      for (let stopIndex = 0; stopIndex < 3; stopIndex++)
        for (const run of runs) {
          const driver = drivers[run.driver]!;
          const mine = (await get('/dispatch/mine', driver.headers)).json<{ active: unknown }>();
          const detail = DispatchRunDetailSchema.parse(mine.active);
          expect(detail.run.id).toBe(run.command.runId);
          const stop = detail.run.stops[stopIndex]!,
            order = detail.orders.find((entry) => entry.id === stop.orderId)!;
          const command: DispatchCommand = {
            type: 'DELIVER',
            runId: detail.run.id,
            expectedVersion: detail.run.version,
            orderId: order.id,
            expectedRevision: order.revision,
          };
          if (!stopIndex)
            expect(
              (
                await post(
                  '/dispatch/commands',
                  { ...command, expectedVersion: 99 },
                  driver.headers,
                )
              ).statusCode,
            ).toBe(409);
          const key = systemIdGen.next(),
            response = await post('/dispatch/commands', command, driver.headers, key);
          expect(response.statusCode, response.body).toBe(200);
          // Discard the successful reply, remove only its HTTP cache, and replay the original command.
          await db.deleteFrom('idempotency_keys').where('key', '=', key).execute();
          expect((await post('/dispatch/commands', command, driver.headers, key)).json()).toEqual(
            response.json(),
          );
        }
      for (const run of runs) {
        const driver = drivers[run.driver]!,
          key = systemIdGen.next();
        const command = { type: 'RETURN', runId: run.command.runId, expectedVersion: 4 };
        const returned = await post('/dispatch/commands', command, driver.headers, key);
        expect(returned.statusCode, returned.body).toBe(200);
        expect((await post('/dispatch/commands', command, driver.headers, key)).json()).toEqual(
          returned.json(),
        );
        // Automatic assignment is not configured here (no shop position): no plan, no line.
        expect((await get('/dispatch/mine', driver.headers)).json()).toEqual({
          active: null,
          next: null,
          line: null,
        });
        expect((await get(`/dispatch/runs/${run.command.runId}`, driver.headers)).statusCode).toBe(
          404,
        );
        expect(
          DriverShiftSchema.parse(
            (await get(`/driver-shifts/${driver.shift}`, driver.headers)).json(),
          ),
          // Note 6 (D-6): the shift records the hub's one bank setting; the issue above is
          // an older shop's real cash and is settled as before.
        ).toMatchObject({ status: 'OPEN', bankCents: 2000, version: 1 });
        completedRuns.push(run.command.runId);
      }
      expect(DispatchBoardSchema.parse((await get('/dispatch/board')).json())).toMatchObject({
        readyOrders: [],
        runs: [],
      });
    }
    clock.set('2026-11-08T20:00:00Z');
    await relogin();
    for (const driver of drivers) {
      // Preserve the original operational-isolation assertions before collecting:
      // successful delivery itself never marks these orders paid or changes their quote.
      const completed = await db
        .selectFrom('delivery_run_stops as s')
        .innerJoin('delivery_runs as r', 'r.id', 's.run_id')
        .select('s.order_id')
        .where('r.shift_id', '=', driver.shift)
        .where('s.delivered_at', 'is not', null)
        .execute();
      for (const stop of completed) {
        const order = (await new OrderStore(db, clock, systemIdGen).get(stop.order_id))!,
          before = snapshots.get(stop.order_id)!;
        expect(order).toMatchObject({
          fulfillmentStatus: 'DELIVERED',
          paymentStatus: 'UNPAID',
          revision: before.revision + 2,
          quote: before.quote,
        });
        if (!order.quote.ok) throw new Error('Expected priced delivery');
        const state = (await money().get(location, driver.shift))!;
        await money().execute(
          location,
          {
            type: 'CAPTURE_CASH',
            shiftId: driver.shift,
            expectedVersion: state.version,
            orderId: order.id,
            expectedRevision: order.revision,
            amountCents: order.quote.totalCents,
            tenderedCents: order.quote.totalCents,
          },
          cashContext(),
        );
      }
      let state = (await money().get(location, driver.shift))!;
      await money().execute(
        location,
        {
          type: 'HAND_IN',
          shiftId: driver.shift,
          expectedVersion: state.version,
          drawerId,
          amountCents: state.projection.cashBalanceCents,
          reason: 'Manager counted all cash and received receipts',
        },
        cashContext(),
      );
      state = (await money().get(location, driver.shift))!;
      await money().execute(
        location,
        {
          type: 'SETTLE',
          shiftId: driver.shift,
          expectedVersion: state.version,
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        },
        cashContext(),
      );
      expect(await money().get(location, driver.shift)).toMatchObject({
        status: 'SETTLED',
        projection: { cashBalanceCents: 0 },
        settlement: { varianceCents: 0, bankIssuedCents: driver.bank },
      });
      await okPost(
        '/driver-shifts/commands',
        { type: 'CLOSE', shiftId: driver.shift, expectedVersion: 1 },
        driver.headers,
      );
      expect(
        DriverShiftSchema.parse(
          (await get(`/driver-shifts/${driver.shift}`, driver.headers)).json(),
        ),
      ).toMatchObject({
        status: 'CLOSED',
        // Note 6 (D-6): the hub's one bank setting.
        bankCents: 2000,
        version: 2,
        openedAt: '2026-11-08T12:00:00.000Z',
        closedAt: '2026-11-08T20:00:00.000Z',
      });
    }
    const orders = new OrderStore(db, clock, systemIdGen);
    let totalCents = 0;
    for (const [id, before] of snapshots) {
      const after = await orders.get(id);
      expect(after).toMatchObject({
        fulfillmentStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        revision: before.revision + 3,
        quote: before.quote,
      });
      if (!after?.quote.ok) throw new Error('Expected retained hub quote');
      totalCents += after.quote.totalCents;
      const events = await orders.events(id);
      expect(events.filter((event) => event.event.type === 'OrderOutForDelivery')).toHaveLength(1);
      expect(events.filter((event) => event.event.type === 'OrderDelivered')).toHaveLength(1);
      expect(events.filter((event) => event.event.type === 'OrderCashCaptured')).toHaveLength(1);
      expect(new Set(events.map((event) => event.seq)).size).toBe(events.length);
    }
    expect(snapshots.size).toBe(18);
    expect(totalCents).toBe(34182);
    expect((await money().drawers(location))[0]).toMatchObject({
      id: drawerId,
      balanceCents: 44182,
    });
    expect(await db.selectFrom('payments').select('id').execute()).toHaveLength(18);
    expect(
      await db.selectFrom('delivery_runs').select('id').where('status', '=', 'RETURNED').execute(),
    ).toHaveLength(6);
    expect(
      await db
        .selectFrom('delivery_run_stops')
        .select('order_id')
        .where('active', '=', true)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('delivery_events')
        .select('id')
        .where('run_id', 'in', completedRuns)
        .execute(),
    ).toHaveLength(30);
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('kind', '=', 'ORIGINAL')
        .execute(),
    ).toHaveLength(18);
    expect(await db.selectFrom('print_jobs').select('id').execute()).toEqual([]);
    expect(
      await db
        .selectFrom('outbox_events')
        .select('id')
        .where('event_type', '=', 'dispatch.changed')
        .execute(),
    ).toHaveLength(30);
  }, 30000);
});
