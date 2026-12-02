import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayReviewSchema,
  OrderTendersSchema,
  RecordedTenderResultSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  CashStore,
  createDb,
  DispatchStore,
  DriverShiftStore,
  hashPin,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  StaffStore,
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
import { defaultCustomer } from './helpers/customer';
import {
  loginWithPin,
  PINS,
  refreshLogins,
  seedStaff,
  staffHeaders,
  type StaffFixture,
} from './helpers/staff';
import { readyDriver } from './helpers/ready-driver';

/**
 * Owner decisions of 2026-11-22. Q-83: marking a delivery out or delivered by hand needs the
 * dispatch right and a paid order; picked up, served and completed need the right to edit
 * orders. Q-81: a manager re-opens and cancels an order that has left or is completed.
 */
const base = testDatabaseBaseUrl();

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe.skipIf(!base)('re-open and cancel after the sale; who finishes an order', () => {
  let db: Db;
  // 19:00 Pacific on Tuesday 10 Nov: the shop is open; business date 2026-11-10.
  const clock = fakeClock('2026-11-11T03:00:00.000Z');
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_reopen'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await db.destroy();
  });

  /** A fresh shop: its own location, menu, terminal, staff, a cook, a driver and a KDS station. */
  async function world() {
    const location = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Synthetic reopen',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, SESSION_IDLE_SECONDS: '3600' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    apps.push(app);
    await app.ready();
    let staff: StaffFixture = await seedStaff(db, app, location, clock.now());
    const person = async (roleId: 'COOK' | 'DRIVER', pin: string) => {
      const id = systemIdGen.next();
      await new StaffStore(db).createEmployee({
        id,
        locationId: location,
        displayName: roleId === 'COOK' ? 'Cook' : 'Driver',
        roleId,
        pinHash: await hashPin(pin),
        now: clock.now(),
      });
      const { token } = await loginWithPin(app, staff.deviceToken, pin, id);
      return { id, headers: staffHeaders(token, staff.deviceToken) };
    };
    const cook = await person('COOK', '4444');
    const driver = await person('DRIVER', '5555');
    const station = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: location,
        name: 'Make line',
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
    const headersOf = (who: 'owner' | 'manager' | 'cashier' | Record<string, string>) =>
      typeof who === 'string' ? staff[who].headers : who;
    const post = (
      url: string,
      payload: object,
      who: 'owner' | 'manager' | 'cashier' | Record<string, string> = 'cashier',
    ) =>
      app.inject({
        method: 'POST',
        url: `/v1${url}`,
        headers: { ...headersOf(who), 'idempotency-key': systemIdGen.next() },
        payload,
      });
    const get = async (url: string, who: 'manager' | 'cashier' = 'cashier') =>
      app.inject({ method: 'GET', url: `/v1${url}`, headers: staff[who].headers });
    const step = async (
      o: { id: string; revision: number },
      action: string,
      who: 'owner' | 'manager' | 'cashier' | Record<string, string> = 'cashier',
    ) => post(`/orders/${o.id}/fulfillment`, { expectedRevision: o.revision, action }, who);
    const ok = (res: Awaited<ReturnType<typeof post>>) => {
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.json<OrderSnapshot>();
    };
    const pay = async (
      o: OrderSnapshot,
      tender: 'CASH' | 'CREDIT',
      amountCents?: number,
      dueCents?: number,
    ) => {
      const total = o.quote.ok ? o.quote.totalCents : 0;
      const amount = amountCents ?? total;
      const res = await post('/tenders', {
        orderId: o.id,
        expectedRevision: o.revision,
        tender,
        amountCents: amount,
        ...(dueCents === undefined ? {} : { dueCents }),
        ...(tender === 'CASH' ? { tenderedCents: amount } : {}),
      });
      expect(res.statusCode, res.body).toBe(201);
      return RecordedTenderResultSchema.parse(res.json());
    };
    const current = async (id: string) => (await new OrderStore(db, clock, systemIdGen).get(id))!;
    /** A pickup sold through the API: made in the kitchen, picked up, paid, completed. */
    const completedPickup = async (tender: 'CASH' | 'CREDIT' = 'CASH') => {
      const draft = ok(
        await post('/orders', {
          channel: 'COUNTER',
          customer: await defaultCustomer(db, location, staff),
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [
              {
                lineId: 'a',
                itemId: 'pizza_cheese',
                variantId: 'large',
                quantity: 1,
                modifiers: [],
              },
            ],
            couponCodes: [],
          },
        }),
      );
      const sent = ok(await post(`/orders/${draft.id}/submit`, { expectedRevision: 1 }));
      const fired = ok(await step(sent, 'FIRE'));
      const ready = ok(await step(fired, 'READY', 'manager'));
      const picked = ok(await step(ready, 'PICKED_UP'));
      const paid = await pay(picked, tender);
      const done = ok(await step(await current(picked.id), 'COMPLETED'));
      expect(done).toMatchObject({ fulfillmentStatus: 'COMPLETED', paymentStatus: 'PAID' });
      return { order: done, paymentId: paid.paymentId };
    };
    /** An order written straight into the store at a status (no kitchen tickets). */
    const fixture = async (
      type: 'PICKUP' | 'DELIVERY' | 'DINE_IN',
      fulfillmentStatus: OrderSnapshot['fulfillmentStatus'],
      totalCents: number,
      paymentStatus: OrderSnapshot['paymentStatus'] = 'UNPAID',
    ) => {
      const now = clock.now().toISOString();
      const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
        fulfillmentStatus,
        paymentStatus,
        displayNumber: null,
        businessDate: '2026-11-10',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: now,
        submittedAt: now,
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: totalCents,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents,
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
        actor,
        occurredAt: clock.now(),
      });
      return snapshot;
    };
    const cancelAfterSale = (
      o: { id: string; revision: number },
      who: 'owner' | 'manager' | 'cashier' = 'manager',
      extra: object = {},
    ) =>
      post(
        `/orders/${o.id}/cancel-after-sale`,
        { expectedRevision: o.revision, reason: 'Customer complaint', ...extra },
        who,
      );
    const code = (res: Awaited<ReturnType<typeof post>>) => res.json<ErrorBody>().error.code;
    const tickets = async (orderId: string) =>
      (
        await db
          .selectFrom('production_tickets')
          .select(['kind', 'status'])
          .where('order_id', '=', orderId)
          .execute()
      ).map((t) => `${t.kind} ${t.status}`);
    return {
      app,
      location,
      menuId,
      get staff() {
        return staff;
      },
      async relogin() {
        staff = await refreshLogins(app, staff);
      },
      cook,
      driver,
      post,
      get,
      step,
      ok,
      pay,
      current,
      completedPickup,
      fixture,
      cancelAfterSale,
      code,
      tickets,
    };
  }

  it('Q-83: a cashier cannot mark a delivery out or delivered by hand; an unpaid one goes on a run', async () => {
    const w = await world();
    const unpaid = await w.fixture('DELIVERY', 'READY', 3000);
    const byCashier = await w.step(unpaid, 'OUT_FOR_DELIVERY');
    expect(byCashier.statusCode).toBe(403);
    expect(byCashier.json<ErrorBody>().error.details).toMatchObject({
      permission: 'DELIVERY_DISPATCH',
      overridable: false,
    });
    // No PIN sheet can approve it: the message must not promise one.
    expect(byCashier.json<ErrorBody>().error.message).toBe(
      'You are not allowed to do this step. Ask a manager to sign in.',
    );
    // Unpaid: nobody could record its cash once it is gone without a run.
    const byManager = await w.step(unpaid, 'OUT_FOR_DELIVERY', 'manager');
    expect(byManager.statusCode).toBe(409);
    expect(byManager.json<ErrorBody>().error).toMatchObject({
      code: 'DELIVERY_UNPAID_NEEDS_RUN',
      message:
        "This order is not paid. Send it out on a driver's run so the driver can record the cash, or take payment first.",
    });
    // Part paid still owes money.
    await w.pay(unpaid, 'CREDIT', 1000, 3000);
    const part = await w.current(unpaid.id);
    expect(part.paymentStatus).toBe('PARTIALLY_PAID');
    expect(w.code(await w.step(part, 'OUT_FOR_DELIVERY', 'owner'))).toBe(
      'DELIVERY_UNPAID_NEEDS_RUN',
    );
    // Paid in full at the counter (Credit on the shop's terminal): a manager may move it.
    await w.pay(part, 'CREDIT', 2000, 2000);
    const paid = await w.current(unpaid.id);
    expect(paid.paymentStatus).toBe('PAID');
    const out = w.ok(await w.step(paid, 'OUT_FOR_DELIVERY', 'manager'));
    expect(out.fulfillmentStatus).toBe('OUT_FOR_DELIVERY');
    expect((await w.step(out, 'DELIVERED')).statusCode).toBe(403);
    // A driver has the dispatch right, but not the right to finish an order.
    const delivered = w.ok(await w.step(out, 'DELIVERED', w.driver.headers));
    expect(delivered.fulfillmentStatus).toBe('DELIVERED');
    const driverCompletes = await w.step(delivered, 'COMPLETED', w.driver.headers);
    expect(driverCompletes.statusCode).toBe(403);
    expect(driverCompletes.json<ErrorBody>().error.details).toMatchObject({
      permission: 'ORDER_EDIT',
    });
    expect(w.ok(await w.step(delivered, 'COMPLETED')).fulfillmentStatus).toBe('COMPLETED');

    // A $0 order owes nothing: it may be moved by hand.
    const free = await w.fixture('DELIVERY', 'READY', 0, 'COMPED');
    expect(w.ok(await w.step(free, 'OUT_FOR_DELIVERY', 'manager')).fulfillmentStatus).toBe(
      'OUT_FOR_DELIVERY',
    );
  });

  it('Q-83: picked up, served and completed need the right to edit orders (a cook may not)', async () => {
    const w = await world();
    const pickup = await w.fixture('PICKUP', 'READY', 1500, 'PAID');
    const byCook = await w.step(pickup, 'PICKED_UP', w.cook.headers);
    expect(byCook.statusCode).toBe(403);
    expect(byCook.json<ErrorBody>().error.details).toMatchObject({
      permission: 'ORDER_EDIT',
      overridable: false,
    });
    expect(byCook.json<ErrorBody>().error.message).toBe(
      'You are not allowed to do this step. Ask a manager to sign in.',
    );
    const picked = w.ok(await w.step(pickup, 'PICKED_UP'));
    expect((await w.step(picked, 'COMPLETED', w.cook.headers)).statusCode).toBe(403);
    expect(w.ok(await w.step(picked, 'COMPLETED')).fulfillmentStatus).toBe('COMPLETED');
    const table = await w.fixture('DINE_IN', 'READY', 1500, 'PAID');
    expect((await w.step(table, 'SERVED', w.cook.headers)).statusCode).toBe(403);
    expect(w.ok(await w.step(table, 'SERVED')).fulfillmentStatus).toBe('SERVED');
    // The kitchen still bumps its own food.
    const cooking = await w.fixture('PICKUP', 'IN_PRODUCTION', 1500, 'PAID');
    expect(w.ok(await w.step(cooking, 'READY', w.cook.headers)).fulfillmentStatus).toBe('READY');
  });

  it('Q-81: a cashier with a manager PIN cancels a completed sale; the kitchen stays quiet and the payment can be undone', async () => {
    const w = await world();
    const { order, paymentId } = await w.completedPickup('CASH');
    const before = await w.tickets(order.id);
    expect(before.length).toBeGreaterThan(0);

    // The ordinary cancel still stops once the food has left.
    expect(
      (
        await w.post(
          `/orders/${order.id}/cancel`,
          { expectedRevision: order.revision, reason: 'x' },
          'manager',
        )
      ).statusCode,
    ).toBe(409);
    // A reason is required.
    expect(
      (
        await w.post(
          `/orders/${order.id}/cancel-after-sale`,
          { expectedRevision: order.revision },
          'manager',
        )
      ).statusCode,
    ).toBe(400);
    // A cashier is asked for a manager, for exactly this order and reason.
    const asked = await w.cancelAfterSale(order, 'cashier');
    expect(asked.statusCode).toBe(403);
    const details = asked.json<ErrorBody>().error.details ?? {};
    expect(details).toMatchObject({ permission: 'ORDER_CANCEL', overridable: true });
    const approval = await w.post(
      '/auth/override',
      {
        pin: PINS.manager,
        permission: 'ORDER_CANCEL',
        reason: 'Customer complaint',
        challenge: details['challenge'],
      },
      'cashier',
    );
    expect(approval.statusCode, approval.body).toBe(201);
    const { overrideId } = approval.json<{ overrideId: string }>();
    // An approval for another reason is not this one's.
    expect(
      (await w.cancelAfterSale(order, 'cashier', { reason: 'Other', overrideId })).statusCode,
    ).toBe(403);
    const cancelled = w.ok(await w.cancelAfterSale(order, 'cashier', { overrideId }));
    expect(cancelled).toMatchObject({ fulfillmentStatus: 'CANCELLED', paymentStatus: 'PAID' });

    const last = await db
      .selectFrom('order_events')
      .select(['type', 'payload', 'employee_id'])
      .where('order_id', '=', order.id)
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(last).toMatchObject({
      type: 'OrderCancelledAfterSale',
      payload: {
        reason: 'Customer complaint',
        from: 'COMPLETED',
        approvedBy: w.staff.manager.employeeId,
      },
      employee_id: w.staff.cashier.employeeId,
    });
    // Finished food: no "cancelled" ticket for the kitchen.
    expect(await w.tickets(order.id)).toEqual(before);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'reason', 'details'])
      .where('location_id', '=', w.location)
      .where('target_id', '=', order.id)
      .orderBy('action')
      .execute();
    expect(audit).toMatchObject([
      {
        action: 'MANAGER_OVERRIDE_USED',
        actor_employee_id: w.staff.manager.employeeId,
      },
      {
        action: 'ORDER_CANCELLED_AFTER_SALE',
        actor_employee_id: w.staff.cashier.employeeId,
        reason: 'Customer complaint',
        details: { from: 'COMPLETED', approvedBy: w.staff.manager.employeeId, overrideId },
      },
    ]);
    // The approval is spent.
    const again = await w.cancelAfterSale(cancelled, 'cashier', { overrideId });
    expect(again.statusCode).toBe(409);

    // The payment record then undoes the cash: the money returned is on record.
    const list = OrderTendersSchema.parse(
      (await w.get(`/orders/${order.id}/tenders`)).json(),
    ).payments;
    expect(list).toMatchObject([{ paymentId, canUndo: true, canRefund: false }]);
    const undone = await w.post(
      '/tenders/undo',
      {
        paymentId,
        orderId: order.id,
        expectedRevision: cancelled.revision,
        reason: 'MONEY_RETURNED',
      },
      'manager',
    );
    expect(undone.statusCode, undone.body).toBe(201);
    expect(await w.current(order.id)).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'UNPAID',
    });
  });

  it('Q-81: a manager cancels a delivered order on their own approval; never an order that has not left', async () => {
    const w = await world();
    const ready = await w.fixture('PICKUP', 'READY', 1500, 'PAID');
    const early = await w.cancelAfterSale(ready);
    expect(early.statusCode).toBe(409);
    expect(w.code(early)).toBe('ORDER_NOT_FINISHED');
    const delivery = await w.fixture('DELIVERY', 'DELIVERED', 0, 'COMPED');
    const done = w.ok(await w.cancelAfterSale(delivery));
    expect(done.fulfillmentStatus).toBe('CANCELLED');
    const event = await db
      .selectFrom('order_events')
      .select('payload')
      .where('order_id', '=', delivery.id)
      .where('type', '=', 'OrderCancelledAfterSale')
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({
      from: 'DELIVERED',
      approvedBy: w.staff.manager.employeeId,
    });
  });

  it('Q-81: refuses a sale that already has a refund; the refund path stays for it', async () => {
    const w = await world();
    const { order, paymentId } = await w.completedPickup('CREDIT');
    const refunded = await w.post(
      '/tenders/refund',
      {
        orderId: order.id,
        paymentId,
        expectedRevision: order.revision,
        amountCents: 100,
        reason: 'Cold pizza',
      },
      'manager',
    );
    expect(refunded.statusCode, refunded.body).toBe(201);
    const after = await w.current(order.id);
    const res = await w.cancelAfterSale(after);
    expect(res.statusCode).toBe(409);
    expect(w.code(res)).toBe('ORDER_ALREADY_REFUNDED');
    expect((await w.current(order.id)).fulfillmentStatus).toBe('COMPLETED');
  });

  it('Q-81: refuses while the delivery`s run is out, and an order paid in driver cash', async () => {
    const w = await world();
    const actor = { employeeId: w.staff.manager.employeeId, deviceId: w.staff.deviceId };
    const manage = () => ({ actor, key: systemIdGen.next(), canManage: true });
    const shiftId = systemIdGen.next(),
      runId = systemIdGen.next();
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      w.location,
      { type: 'OPEN', shiftId, employeeId: w.driver.id, bankCents: 0 },
      manage(),
    );
    // Q-82: a driver leaves only clocked in and with a bank.
    const bank = await readyDriver(db, {
      locationId: w.location,
      shiftId,
      employeeId: w.driver.id,
      clock,
    });
    const order = await w.fixture('DELIVERY', 'READY', 3000);
    const dispatch = new DispatchStore(db, clock, systemIdGen);
    await dispatch.execute(
      w.location,
      {
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId: order.id, expectedRevision: 1 }],
      },
      manage(),
    );
    const out = await w.current(order.id);
    const onRun = await w.cancelAfterSale(out);
    expect(onRun.statusCode).toBe(409);
    expect(w.code(onRun)).toBe('ORDER_ON_ACTIVE_RUN');
    await dispatch.execute(
      w.location,
      { type: 'DELIVER', runId, expectedVersion: 1, orderId: order.id, expectedRevision: 2 },
      manage(),
    );
    await new CashStore(db, clock, systemIdGen).execute(
      w.location,
      {
        type: 'CAPTURE_CASH',
        shiftId,
        expectedVersion: bank.version,
        orderId: order.id,
        expectedRevision: 3,
        amountCents: 3000,
        tenderedCents: 3000,
      },
      {
        actor: { employeeId: w.driver.id, deviceId: w.staff.deviceId },
        key: systemIdGen.next(),
        canManage: false,
      },
    );
    await dispatch.execute(w.location, { type: 'RETURN', runId, expectedVersion: 2 }, manage());
    const paid = await w.current(order.id);
    expect(paid).toMatchObject({ fulfillmentStatus: 'DELIVERED', paymentStatus: 'PAID' });
    // Driver cash cannot be given back in the POS yet (it needs a database change): the
    // order is not cancelled, so the books never show a sale gone with its cash still counted.
    const driverCash = await w.cancelAfterSale(paid);
    expect(driverCash.statusCode).toBe(409);
    expect(w.code(driverCash)).toBe('ORDER_HOLDS_DRIVER_CASH');
    expect((await w.current(order.id)).fulfillmentStatus).toBe('DELIVERED');
  });

  // Q-89 (owner, 2026-11-23): money back while the driver still holds the cash.
  it('Q-89: before the driver is cashed out, a manager`s refund comes off what the driver hands in', async () => {
    const w = await world();
    const actor = { employeeId: w.staff.manager.employeeId, deviceId: w.staff.deviceId };
    const manage = () => ({ actor, key: systemIdGen.next(), canManage: true });
    const cash = new CashStore(db, clock, systemIdGen);
    const shiftId = systemIdGen.next(),
      runId = systemIdGen.next();
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      w.location,
      { type: 'OPEN', shiftId, employeeId: w.driver.id, bankCents: 0 },
      manage(),
    );
    await readyDriver(db, { locationId: w.location, shiftId, employeeId: w.driver.id, clock });
    const order = await w.fixture('DELIVERY', 'READY', 3000);
    const dispatch = new DispatchStore(db, clock, systemIdGen);
    await dispatch.execute(
      w.location,
      {
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId: order.id, expectedRevision: 1 }],
      },
      manage(),
    );
    await dispatch.execute(
      w.location,
      { type: 'DELIVER', runId, expectedVersion: 1, orderId: order.id, expectedRevision: 2 },
      manage(),
    );
    const { paymentId = '' } = await cash.execute(
      w.location,
      {
        type: 'CAPTURE_CASH',
        shiftId,
        expectedVersion: 1,
        orderId: order.id,
        expectedRevision: 3,
        amountCents: 3000,
        tenderedCents: 3000,
      },
      {
        actor: { employeeId: w.driver.id, deviceId: w.staff.deviceId },
        key: systemIdGen.next(),
        canManage: false,
      },
    );
    await dispatch.execute(w.location, { type: 'RETURN', runId, expectedVersion: 2 }, manage());
    const completed = await w.post(
      `/orders/${order.id}/fulfillment`,
      { expectedRevision: (await w.current(order.id)).revision, action: 'COMPLETED' },
      'manager',
    );
    expect(completed.statusCode, completed.body).toBe(200);
    // A cashier may not; a manager may, and it is said to come off the driver.
    const body = async () => ({
      paymentId,
      orderId: order.id,
      expectedRevision: (await w.current(order.id)).revision,
      amountCents: 1200,
      reason: 'Missing item',
    });
    expect((await w.post('/tenders/refund', await body(), 'cashier')).statusCode).toBe(403);
    const refund = await w.post('/tenders/refund', await body(), 'manager');
    expect(refund.statusCode, refund.body).toBe(201);
    expect(refund.json()).toMatchObject({
      tender: 'CASH',
      amountCents: 1200,
      remainingCents: 1800,
    });
    expect(await w.current(order.id)).toMatchObject({
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'PARTIALLY_REFUNDED',
    });
    // The driver owes that much less, and no drawer was asked to open.
    expect((await cash.view(w.location, shiftId))?.cash.projection.cashBalanceCents).toBe(1800);
    expect((await cash.view(w.location, shiftId))?.returnedCents).toBe(1200);
    expect(
      await db
        .selectFrom('drawer_opens')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    // Who did it is on record, against the payment.
    const logged = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason'])
      .where('location_id', '=', w.location)
      .where('action', '=', 'TENDER_REFUNDED')
      .where('target_id', '=', paymentId)
      .execute();
    expect(logged).toEqual([
      { actor_employee_id: w.staff.manager.employeeId, reason: 'Missing item' },
    ]);
  });

  it('Q-81: once the driver is cashed out, a manager cancels and gives the driver cash back from the drawer', async () => {
    const w = await world();
    const actor = { employeeId: w.staff.manager.employeeId, deviceId: w.staff.deviceId };
    const manage = () => ({ actor, key: systemIdGen.next(), canManage: true });
    const cash = new CashStore(db, clock, systemIdGen);
    const shiftId = systemIdGen.next(),
      runId = systemIdGen.next(),
      drawerId = systemIdGen.next();
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      w.location,
      { type: 'OPEN', shiftId, employeeId: w.driver.id, bankCents: 0 },
      manage(),
    );
    // Q-82: a driver leaves only clocked in and with a bank ($0: it moves no money, and the
    // cash versions below are one higher for it).
    await readyDriver(db, { locationId: w.location, shiftId, employeeId: w.driver.id, clock });
    const order = await w.fixture('DELIVERY', 'READY', 3000);
    const dispatch = new DispatchStore(db, clock, systemIdGen);
    await dispatch.execute(
      w.location,
      {
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId: order.id, expectedRevision: 1 }],
      },
      manage(),
    );
    await dispatch.execute(
      w.location,
      { type: 'DELIVER', runId, expectedVersion: 1, orderId: order.id, expectedRevision: 2 },
      manage(),
    );
    const { paymentId = '' } = await cash.execute(
      w.location,
      {
        type: 'CAPTURE_CASH',
        shiftId,
        expectedVersion: 1,
        orderId: order.id,
        expectedRevision: 3,
        amountCents: 3000,
        tenderedCents: 3000,
      },
      {
        actor: { employeeId: w.driver.id, deviceId: w.staff.deviceId },
        key: systemIdGen.next(),
        canManage: false,
      },
    );
    await dispatch.execute(w.location, { type: 'RETURN', runId, expectedVersion: 2 }, manage());
    // Not cashed out yet: the undo says what to do first.
    const early = await w.post(
      '/tenders/undo',
      {
        paymentId,
        orderId: order.id,
        expectedRevision: (await w.current(order.id)).revision,
        reason: 'MONEY_RETURNED',
      },
      'manager',
    );
    expect(early.statusCode).toBe(409);
    expect(early.json<ErrorBody>().error).toMatchObject({
      code: 'TENDER_DRIVER_NOT_SETTLED',
      message:
        'A driver who collected cash on this order has not been cashed out yet. Cash the driver out first, then give the money back from the drawer.',
    });
    await cash.execute(
      w.location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Register', openingCents: 0 },
      manage(),
    );
    await cash.execute(
      w.location,
      {
        type: 'HAND_IN',
        shiftId,
        expectedVersion: 2,
        drawerId,
        amountCents: 3000,
        reason: 'End of run',
      },
      manage(),
    );
    await cash.execute(
      w.location,
      {
        type: 'SETTLE',
        shiftId,
        expectedVersion: 3,
        expectedBalanceCents: 0,
        receiptsReceived: true,
        allCashReceived: true,
      },
      manage(),
    );
    const cancelled = w.ok(await w.cancelAfterSale(await w.current(order.id)));
    expect(cancelled).toMatchObject({ fulfillmentStatus: 'CANCELLED', paymentStatus: 'PAID' });
    const list = OrderTendersSchema.parse(
      (await w.get(`/orders/${order.id}/tenders`)).json(),
    ).payments;
    expect(list).toMatchObject([{ paymentId, tender: 'DRIVER_CASH', canUndo: true }]);
    const body = { paymentId, orderId: order.id, expectedRevision: cancelled.revision };
    // A cashier is asked for a manager, as for any undo.
    expect(
      (await w.post('/tenders/undo', { ...body, reason: 'MONEY_RETURNED' }, 'cashier')).statusCode,
    ).toBe(403);
    const wrong = await w.post('/tenders/undo', { ...body, reason: 'WRONG_BUTTON' }, 'manager');
    expect(w.code(wrong)).toBe('TENDER_DRIVER_CASH_RETURN_ONLY');
    const undone = await w.post('/tenders/undo', { ...body, reason: 'MONEY_RETURNED' }, 'manager');
    expect(undone.statusCode, undone.body).toBe(201);
    expect(await w.current(order.id)).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'UNPAID',
    });
    // Nothing is left held: the day can close.
    const review = BusinessDayReviewSchema.parse(
      (await w.get('/business-days/review?date=2026-11-10', 'manager')).json(),
    );
    expect(review.readiness.cancelledWithPayments ?? []).toEqual([]);
  });

  it('Q-83: the counter takes cash for a delivery that is on no run', async () => {
    const w = await world();
    const order = await w.fixture('DELIVERY', 'READY', 2500);
    const paid = await w.pay(order, 'CASH');
    expect(paid).toMatchObject({ tender: 'CASH', amountCents: 2500 });
    expect(await w.current(order.id)).toMatchObject({ paymentStatus: 'PAID' });
  });

  it('Q-81: a sale on a closed business day is not cancelled; its refund is recorded on today', async () => {
    const w = await world();
    const { order, paymentId } = await w.completedPickup('CASH');
    // The next day: close 10 Nov.
    clock.advanceMinutes(24 * 60);
    await w.relogin();
    const review = BusinessDayReviewSchema.parse(
      (await w.get('/business-days/review?date=2026-11-10', 'manager')).json(),
    );
    const closed = await w.post(
      '/business-days/close',
      { businessDate: '2026-11-10', reviewToken: review.reviewToken },
      'manager',
    );
    expect(closed.statusCode, closed.body).toBe(201);
    const res = await w.cancelAfterSale(order);
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: 'ORDER_DAY_CLOSED' });
    expect((await w.current(order.id)).fulfillmentStatus).toBe('COMPLETED');
    // The refund path takes it, on today's books.
    const refund = await w.post(
      '/tenders/refund',
      {
        orderId: order.id,
        paymentId,
        expectedRevision: order.revision,
        amountCents: order.quote.ok ? order.quote.totalCents : 0,
        reason: 'Customer complaint',
      },
      'manager',
    );
    expect(refund.statusCode, refund.body).toBe(201);
    const journal = await db
      .selectFrom('journal_transactions')
      .select('business_date')
      .where('location_id', '=', w.location)
      .where('source_type', '=', 'TENDER_REFUNDED')
      .executeTakeFirstOrThrow();
    expect(journal.business_date).toBe('2026-11-11');
  });
});
