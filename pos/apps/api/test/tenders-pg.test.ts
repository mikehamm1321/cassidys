import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  OrderTendersSchema,
  RecordedTenderResultSchema,
  RefundedTenderResultSchema,
  UndoneTenderResultSchema,
  CorrectedTenderResultSchema,
  TenderCorrectionPageSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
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
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * M6-T06 (ADR-0014): recording Cash or Credit over HTTP. Card payments are off on this hub,
 * as at the shop: recording needs no card setup and no internet.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('recording how an order was paid (M6-T06)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cook: Record<string, string>;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_tenders'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'tenders_api',
        name: 'Tenders',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'tenders_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cook = staffHeaders(token, staff.deviceToken);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  async function order(totalCents: number, type: 'PICKUP' | 'DELIVERY' = 'PICKUP') {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: 'ACCEPTED',
      paymentStatus: 'UNPAID',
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
    return id;
  }
  const post = (body: object, headers = staff.cashier.headers, key: string = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/tenders',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const paymentStatus = async (orderId: string) =>
    (
      await db
        .selectFrom('orders')
        .select('payment_status')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).payment_status;

  it('a cashier records cash and gets the change; a repeat of the same press records nothing more', async () => {
    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.json<{ cardPayments: boolean }>().cardPayments).toBe(false);
    const orderId = await order(2189);
    const key = systemIdGen.next();
    const body = {
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 2189,
      tenderedCents: 2500,
    };
    const first = await post(body, staff.cashier.headers, key);
    expect(first.statusCode).toBe(201);
    const saved = RecordedTenderResultSchema.parse(first.json());
    expect(saved).toMatchObject({ orderId, tender: 'CASH', amountCents: 2189, changeCents: 311 });
    expect(await paymentStatus(orderId)).toBe('PAID');
    const again = await post(body, staff.cashier.headers, key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', orderId).execute(),
    ).toHaveLength(1);
    // A new press on the paid order is refused plainly.
    const late = await post({ ...body, expectedRevision: 2 });
    expect(late.statusCode).toBe(409);
    expect(late.json<{ error: { code: string } }>().error.code).toBe('TENDER_ORDER_UNAVAILABLE');
  });

  it('only managers correct completed counter receipts; lookup is dated and retries replay exactly', async () => {
    const orderId = await order(2189);
    const recorded = RecordedTenderResultSchema.parse(
      (
        await post({
          orderId,
          expectedRevision: 1,
          tender: 'CASH',
          amountCents: 2189,
          tenderedCents: 2500,
        })
      ).json(),
    );
    const orders = new OrderStore(db, clock, systemIdGen),
      paid = await orders.get(orderId);
    if (!paid) throw new Error('Missing fixture');
    await orders.revise(orderId, 2, {
      snapshot: { ...paid, revision: 3, fulfillmentStatus: 'COMPLETED' },
      actor: { employeeId: staff.manager.employeeId, deviceId: staff.deviceId },
      occurredAt: clock.now(),
      events: [{ type: 'OrderCompleted' }],
    });
    const body = {
      orderId,
      paymentId: recorded.paymentId,
      expectedRevision: 3,
      tender: 'CREDIT',
      reason: 'Synthetic cash button error',
    };
    const key = systemIdGen.next();
    const correct = (headers = staff.manager.headers, payload: object = body, useKey = key) =>
      app.inject({
        method: 'POST',
        url: '/v1/tenders/correct',
        headers: { ...headers, 'idempotency-key': useKey },
        payload,
      });
    expect((await correct(staff.cashier.headers)).statusCode).toBe(403);
    expect((await correct(cook)).statusCode).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/tenders/correct', payload: body })).statusCode,
    ).toBe(401);
    const res = await correct();
    expect(res.statusCode).toBe(201);
    expect(CorrectedTenderResultSchema.parse(res.json())).toMatchObject({
      from: 'CASH',
      to: 'CREDIT',
      amountCents: 2189,
      orderRevision: 4,
    });
    expect((await correct()).json<unknown>()).toEqual(res.json<unknown>());
    expect((await correct(staff.manager.headers, { ...body, tender: 'CASH' })).statusCode).toBe(
      422,
    );
    expect(
      (await correct(staff.manager.headers, { ...body, reason: '' }, systemIdGen.next()))
        .statusCode,
    ).toBe(400);
    expect((await correct(staff.manager.headers, body, systemIdGen.next())).statusCode).toBe(409);
    expect(await paymentStatus(orderId)).toBe('PAID');
    const list = (query = '', headers = staff.manager.headers) =>
      app.inject({ method: 'GET', url: `/v1/reports/daily-close/tenders${query}`, headers });
    const page = await list('?date=2026-11-10');
    expect(page.statusCode).toBe(200);
    expect(
      TenderCorrectionPageSchema.parse(page.json()).payments.find(
        (p) => p.paymentId === recorded.paymentId,
      ),
    ).toMatchObject({ tender: 'CREDIT', originalTender: 'CASH', orderRevision: 4 });
    expect((await list('', staff.cashier.headers)).statusCode).toBe(403);
    for (const query of [
      '?date=2026-02-30',
      '?after=bad',
      '?limit=100000',
      '?locationId=other',
      '?date=2026-11-11',
    ])
      expect((await list(query)).statusCode).toBe(400);
  });

  it('records credit with who pressed it; cooks and strangers cannot', async () => {
    const orderId = await order(4250);
    const body = { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 4250 };
    // Refused at the door (the route's permission), before the store is asked.
    const refused = await post(body, cook);
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
    expect(
      (await app.inject({ method: 'POST', url: '/v1/tenders', payload: body })).statusCode,
    ).toBe(401);
    expect(await paymentStatus(orderId)).toBe('UNPAID');
    const res = await post(body, staff.manager.headers);
    expect(res.statusCode).toBe(201);
    expect(RecordedTenderResultSchema.parse(res.json())).toMatchObject({
      tender: 'CREDIT',
      changeCents: 0,
    });
    const row = await db
      .selectFrom('payments as p')
      .innerJoin('money_commands as c', 'c.id', 'p.command_id')
      .select(['p.tender_type', 'c.actor_id', 'c.device_id'])
      .where('p.order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      tender_type: 'CARD_EXTERNAL',
      actor_id: staff.manager.employeeId,
      device_id: staff.deviceId,
    });
  });

  it('answers each refusal with its own code and records nothing', async () => {
    const orderId = await order(3000);
    const body = { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 3000 };
    const code = async (over: object) => {
      const res = await post({ ...body, ...over });
      return `${String(res.statusCode)} ${res.json<{ error: { code: string } }>().error.code}`;
    };
    expect(await code({ amountCents: 2000 })).toBe('409 TENDER_AMOUNT_MISMATCH');
    expect(await code({ expectedRevision: 5 })).toBe('409 TENDER_CONFLICT');
    expect(await code({ orderId: systemIdGen.next() })).toBe('404 TENDER_NOT_FOUND');
    expect(await code({ tender: 'CASH' })).toBe('400 VALIDATION_FAILED');
    expect(await code({ tender: 'CHECK' })).toBe('400 VALIDATION_FAILED');
    expect(await code({ tipCents: 500 })).toBe('400 VALIDATION_FAILED');
    // Q-83, Q-88: a delivery's cash is the driver's once the driver has left with it; while
    // it is only planned for a driver, the counter may still take it.
    const delivery = await order(5120, 'DELIVERY');
    const driver = systemIdGen.next(),
      shiftId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: driver,
      locationId: location,
      displayName: 'Synthetic driver',
      roleId: 'DRIVER',
      pinHash: await hashPin('7070'),
      now: clock.now(),
    });
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 0 },
      {
        actor: { employeeId: staff.manager.employeeId, deviceId: staff.deviceId },
        key: systemIdGen.next(),
        canManage: true,
      },
    );
    await db
      .insertInto('delivery_plans')
      .values({
        location_id: location,
        shift_id: shiftId,
        employee_id: driver,
        version: 1,
        updated_at: clock.now(),
      })
      .execute();
    await db
      .insertInto('delivery_plan_stops')
      .values({ location_id: location, shift_id: shiftId, order_id: delivery, position: 1 })
      .execute();
    // The pay sheet is told the same before it offers Cash.
    const cashAllowed = async (id: string) =>
      OrderTendersSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/orders/${id}/tenders`,
            headers: staff.cashier.headers,
          })
        ).json(),
      ).counterCashAllowed;
    expect(await cashAllowed(delivery)).toBe(true);
    // The driver leaves with it: from then on the counter takes Credit only.
    const runId = systemIdGen.next();
    await db.deleteFrom('delivery_plan_stops').where('order_id', '=', delivery).execute();
    await db
      .insertInto('delivery_runs')
      .values({
        id: runId,
        location_id: location,
        shift_id: shiftId,
        employee_id: driver,
        version: 1,
        status: 'DEPARTED',
        departed_at: clock.now(),
        returned_at: null,
      })
      .execute();
    await db
      .insertInto('delivery_run_stops')
      .values({
        location_id: location,
        run_id: runId,
        order_id: delivery,
        position: 1,
        delivered_at: null,
        active: true,
      })
      .execute();
    expect(await cashAllowed(delivery)).toBe(false);
    expect(
      await code({ orderId: delivery, tender: 'CASH', amountCents: 5120, tenderedCents: 6000 }),
    ).toBe('409 TENDER_DRIVER_COLLECTS');
    expect(await paymentStatus(orderId)).toBe('UNPAID');
    expect(await paymentStatus(delivery)).toBe('UNPAID');
    // Planned for the same driver, not yet out: the pay sheet offers Cash and it is taken.
    const planned = await order(4000, 'DELIVERY');
    await db
      .insertInto('delivery_plan_stops')
      .values({ location_id: location, shift_id: shiftId, order_id: planned, position: 1 })
      .execute();
    expect(await cashAllowed(planned)).toBe(true);
    const walkedIn = await post({
      orderId: planned,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 4000,
      tenderedCents: 4000,
    });
    expect(walkedIn.statusCode, walkedIn.body).toBe(201);
    expect(await paymentStatus(planned)).toBe('PAID');
    // On no run and no plan, the counter takes it ("take payment first").
    const offRun = await order(5120, 'DELIVERY');
    expect(await cashAllowed(offRun)).toBe(true);
    const taken = await post({
      orderId: offRun,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 5120,
      tenderedCents: 6000,
    });
    expect(taken.statusCode, taken.body).toBe(201);
    expect(await paymentStatus(offRun)).toBe('PAID');
  });

  const undo = (body: object, headers = staff.manager.headers, key: string = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/tenders/undo',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const tendersOf = async (orderId: string, headers = staff.cashier.headers) => {
    const res = await app.inject({ method: 'GET', url: `/v1/orders/${orderId}/tenders`, headers });
    expect(res.statusCode).toBe(200);
    return OrderTendersSchema.parse(res.json()).payments;
  };
  async function paidOrder(totalCents: number, tender: 'CASH' | 'CREDIT' = 'CASH') {
    const orderId = await order(totalCents);
    const res = await post({
      orderId,
      expectedRevision: 1,
      tender,
      amountCents: totalCents,
      ...(tender === 'CASH' ? { tenderedCents: totalCents } : {}),
    });
    expect(res.statusCode).toBe(201);
    return { orderId, paymentId: RecordedTenderResultSchema.parse(res.json()).paymentId };
  }

  it('a manager undoes a payment pressed by mistake; the order can be paid again (M6-T06b)', async () => {
    const f = await paidOrder(2189);
    expect(await tendersOf(f.orderId)).toMatchObject([
      { paymentId: f.paymentId, tender: 'CASH', amountCents: 2189, undone: false, canUndo: true },
    ]);
    const key = systemIdGen.next();
    const body = {
      paymentId: f.paymentId,
      orderId: f.orderId,
      expectedRevision: 2,
      reason: 'WRONG_BUTTON',
    };
    const res = await undo(body, staff.manager.headers, key);
    expect(res.statusCode).toBe(201);
    expect(UndoneTenderResultSchema.parse(res.json())).toMatchObject({
      paymentId: f.paymentId,
      orderRevision: 3,
      tender: 'CASH',
      amountCents: 2189,
    });
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
    // The same press again changes nothing.
    expect((await undo(body, staff.manager.headers, key)).json()).toEqual(res.json());
    expect(await tendersOf(f.orderId)).toMatchObject([{ undone: true, canUndo: false }]);
    // Recorded again as credit.
    const again = await post({
      orderId: f.orderId,
      expectedRevision: 3,
      tender: 'CREDIT',
      amountCents: 2189,
    });
    expect(again.statusCode).toBe(201);
    expect((await tendersOf(f.orderId)).map((p) => [p.tender, p.undone, p.canUndo])).toEqual([
      ['CASH', true, false],
      ['CREDIT', false, true],
    ]);
    // A second undo of the first payment, and refusals with their own codes.
    const twice = await undo({ ...body, expectedRevision: 4 });
    expect(twice.statusCode).toBe(409);
    expect(twice.json<{ error: { code: string } }>().error.code).toBe('TENDER_ALREADY_UNDONE');
    expect((await undo({ ...body, reason: 'BORED' })).statusCode).toBe(400);
    expect((await undo(body, cook)).statusCode).toBe(403);
  });

  it('a cashier needs a manager PIN for exactly this undo; the approval is spent with it', async () => {
    const f = await paidOrder(4250, 'CREDIT');
    const body = {
      paymentId: f.paymentId,
      orderId: f.orderId,
      expectedRevision: 2,
      reason: 'NOT_PAID',
    };
    const asked = await undo(body, staff.cashier.headers);
    expect(asked.statusCode).toBe(403);
    const refusal = asked.json<{
      error: {
        code: string;
        details: { permission: string; overridable: boolean; challenge: string };
      };
    }>().error;
    expect(refusal).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'REFUND', overridable: true },
    });
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    const approve = async (challenge: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/override',
        headers: staff.cashier.headers,
        payload: { pin: PINS.manager, permission: 'REFUND', reason: 'Wrong order', challenge },
      });
      expect(res.statusCode).toBe(201);
      return res.json<{ overrideId: string }>().overrideId;
    };
    // An approval given for another reason is not this undo's.
    const other = await undo({ ...body, reason: 'WRONG_BUTTON' }, staff.cashier.headers);
    const otherId = await approve(
      other.json<{ error: { details: { challenge: string } } }>().error.details.challenge,
    );
    const wrong = await undo({ ...body, overrideId: otherId }, staff.cashier.headers);
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json<{ error: { code: string } }>().error.code).toBe('TENDER_APPROVAL_SPENT');
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    // Nor is an approval given for another payment.
    const elsewhere = await paidOrder(4250, 'CREDIT');
    const asked2 = await undo(
      { ...body, paymentId: elsewhere.paymentId, orderId: elsewhere.orderId },
      staff.cashier.headers,
    );
    const elsewhereId = await approve(
      asked2.json<{ error: { details: { challenge: string } } }>().error.details.challenge,
    );
    const misuse = await undo({ ...body, overrideId: elsewhereId }, staff.cashier.headers);
    expect(misuse.statusCode).toBe(403);
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    const overrideId = await approve(refusal.details.challenge);
    const done = await undo({ ...body, overrideId }, staff.cashier.headers);
    expect(done.statusCode).toBe(201);
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id'])
      .where('target_id', '=', f.paymentId)
      .orderBy('action')
      .execute();
    expect(audit).toEqual([
      { action: 'MANAGER_OVERRIDE_USED', actor_employee_id: staff.manager.employeeId },
      { action: 'TENDER_UNDONE', actor_employee_id: staff.cashier.employeeId },
    ]);
    // Spent: the same approval undoes nothing else.
    const g = await paidOrder(4250, 'CREDIT');
    const reuse = await undo(
      {
        paymentId: g.paymentId,
        orderId: g.orderId,
        expectedRevision: 2,
        reason: 'NOT_PAID',
        overrideId,
      },
      staff.cashier.headers,
    );
    expect(reuse.statusCode).toBe(403);
    expect(await paymentStatus(g.orderId)).toBe('PAID');
  });

  it('a split check over HTTP: two parts, the balance told each time, one answer per press (M6-T07)', async () => {
    const orderId = await order(2599);
    const due = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${orderId}/tenders`,
          headers: staff.cashier.headers,
        })
      ).json<{ dueCents: number }>().dueCents;
    expect(await due()).toBe(2599);
    const listed = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${orderId}/tenders`,
        headers: staff.cashier.headers,
      })
    ).json<{ orderRevision: number }>();
    expect(listed.orderRevision).toBe(1);
    // A part that does not name the balance, or names another one, records nothing.
    const bare = await post({ orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 1000 });
    expect(bare.statusCode).toBe(409);
    expect(bare.json<{ error: { code: string } }>().error.code).toBe('TENDER_AMOUNT_MISMATCH');
    const stale = await post({
      orderId,
      expectedRevision: 1,
      tender: 'CREDIT',
      amountCents: 1000,
      dueCents: 2000,
    });
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('TENDER_AMOUNT_MISMATCH');
    const over = await post({
      orderId,
      expectedRevision: 1,
      tender: 'CREDIT',
      amountCents: 2600,
      dueCents: 2599,
    });
    expect(over.statusCode).toBe(400);
    expect(await paymentStatus(orderId)).toBe('UNPAID');
    const key = systemIdGen.next();
    const part = {
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 1000,
      dueCents: 2599,
      tenderedCents: 2000,
    };
    const first = await post(part, staff.cashier.headers, key);
    expect(first.statusCode).toBe(201);
    expect(RecordedTenderResultSchema.parse(first.json())).toMatchObject({
      amountCents: 1000,
      changeCents: 1000,
      remainingCents: 1599,
    });
    expect((await post(part, staff.cashier.headers, key)).json()).toEqual(first.json());
    expect(await paymentStatus(orderId)).toBe('PARTIALLY_PAID');
    expect(await due()).toBe(1599);
    const second = await post({
      orderId,
      expectedRevision: 2,
      tender: 'CREDIT',
      amountCents: 1599,
      dueCents: 1599,
    });
    expect(RecordedTenderResultSchema.parse(second.json())).toMatchObject({ remainingCents: 0 });
    expect(await paymentStatus(orderId)).toBe('PAID');
    expect(await due()).toBe(0);
    expect((await tendersOf(orderId)).map((p) => `${p.tender} ${p.amountCents}`)).toEqual([
      'CASH 1000',
      'CREDIT 1599',
    ]);
  });

  it('lists an order`s payments only for staff who may record them', async () => {
    const f = await paidOrder(1200, 'CREDIT');
    expect(
      (await app.inject({ method: 'GET', url: `/v1/orders/${f.orderId}/tenders`, headers: cook }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${systemIdGen.next()}/tenders`,
          headers: staff.cashier.headers,
        })
      ).statusCode,
    ).toBe(404);
    const list = await tendersOf(f.orderId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ tender: 'CREDIT', amountCents: 1200, recordedBy: 'Cashier' });
  });

  it('a payment recorded at the register`s terminal asks for its drawer to open (M6-T11)', async () => {
    const opens = () =>
      db
        .selectFrom('drawer_opens')
        .select(['reason', 'payment_id', 'employee_id', 'device_id'])
        .where('location_id', '=', location)
        .orderBy('reason')
        .execute();
    // Every payment above came from a terminal without a drawer.
    expect(await opens()).toEqual([]);
    const printer = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: 'Receipt',
        profile: 'escpos',
        transport: 'TCP',
        host: '192.0.2.10',
        port: 9100,
        enabled: true,
      })
      .execute();
    const set = await app.inject({
      method: 'PUT',
      url: '/v1/register/drawer',
      headers: staff.manager.headers,
      payload: { printerId: printer },
    });
    expect(set.statusCode).toBe(200);
    const cash = await paidOrder(1500);
    // By default the card slip goes into the register too.
    const credit = await paidOrder(900, 'CREDIT');
    const who = { employee_id: staff.cashier.employeeId, device_id: staff.deviceId };
    expect(await opens()).toEqual([
      { reason: 'CASH_PAYMENT', payment_id: cash.paymentId, ...who },
      { reason: 'CREDIT_PAYMENT', payment_id: credit.paymentId, ...who },
    ]);
  });

  it('a manager records money given back on a completed order; the sale stays sold (M6-T06c2)', async () => {
    const orderId = await order(2189);
    const paid = RecordedTenderResultSchema.parse(
      (
        await post({
          orderId,
          expectedRevision: 1,
          tender: 'CASH',
          amountCents: 2189,
          tenderedCents: 2189,
        })
      ).json(),
    );
    const orders = new OrderStore(db, clock, systemIdGen);
    const snapshot = await orders.get(orderId);
    if (!snapshot) throw new Error('Missing fixture');
    await orders.revise(orderId, 2, {
      snapshot: { ...snapshot, revision: 3, fulfillmentStatus: 'COMPLETED' },
      actor: { employeeId: staff.manager.employeeId, deviceId: staff.deviceId },
      occurredAt: clock.now(),
      events: [{ type: 'OrderCompleted' }],
    });
    const body = {
      orderId,
      paymentId: paid.paymentId,
      expectedRevision: 3,
      amountCents: 500,
      reason: 'Cold pizza',
    };
    const key = systemIdGen.next();
    const refund = (headers = staff.manager.headers, payload: object = body, useKey = key) =>
      app.inject({
        method: 'POST',
        url: '/v1/tenders/refund',
        headers: { ...headers, 'idempotency-key': useKey },
        payload,
      });
    const code = (res: Awaited<ReturnType<typeof refund>>) =>
      res.json<{ error: { code: string } }>().error.code;
    // Managers only: a cashier and a cook are refused, and nothing is written.
    const asCashier = await refund(staff.cashier.headers);
    expect(asCashier.statusCode).toBe(403);
    // Stopped at the door, before the request is looked at.
    expect(code(asCashier)).toBe('PERMISSION_DENIED');
    expect((await refund(cook)).statusCode).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/tenders/refund', payload: body })).statusCode,
    ).toBe(401);
    expect(
      (await refund(undefined, { ...body, amountCents: 0 }, systemIdGen.next())).statusCode,
    ).toBe(400);
    expect((await tendersOf(orderId))[0]).toMatchObject({ canRefund: true, refundedCents: 0 });

    const res = await refund();
    expect(res.statusCode).toBe(201);
    const saved = RefundedTenderResultSchema.parse(res.json());
    expect(saved).toMatchObject({
      paymentId: paid.paymentId,
      tender: 'CASH',
      amountCents: 500,
      remainingCents: 1689,
      orderRevision: 4,
    });
    // The same press again is the same refund.
    expect(RefundedTenderResultSchema.parse((await refund()).json())).toEqual(saved);
    expect((await orders.get(orderId))?.fulfillmentStatus).toBe('COMPLETED');
    expect(await paymentStatus(orderId)).toBe('PARTIALLY_REFUNDED');
    expect((await tendersOf(orderId))[0]).toMatchObject({
      canRefund: true,
      refundedCents: 500,
      refunds: [
        { refundId: saved.refundId, amountCents: 500, reason: 'Cold pizza', refundedBy: 'Manager' },
      ],
    });

    // Each refusal has its own code.
    const more = { ...body, expectedRevision: 4 };
    const tooMuch = await refund(undefined, { ...more, amountCents: 1690 }, systemIdGen.next());
    expect(tooMuch.statusCode).toBe(409);
    expect(code(tooMuch)).toBe('TENDER_REFUND_AMOUNT_EXCEEDED');
    const stale = await refund(undefined, body, systemIdGen.next());
    expect(stale.statusCode).toBe(409);
    expect(code(stale)).toBe('TENDER_REFUND_CONFLICT');
    const unknown = await refund(
      undefined,
      { ...more, paymentId: systemIdGen.next() },
      systemIdGen.next(),
    );
    expect(unknown.statusCode).toBe(404);
    expect(code(unknown)).toBe('TENDER_REFUND_NOT_FOUND');
    const open = await paidOrder(900);
    const early = await refund(
      undefined,
      { ...body, orderId: open.orderId, paymentId: open.paymentId, expectedRevision: 2 },
      systemIdGen.next(),
    );
    expect(early.statusCode).toBe(409);
    expect(code(early)).toBe('TENDER_REFUND_NOT_REFUNDABLE');
    expect((await tendersOf(orderId))[0]).toMatchObject({ refundedCents: 500 });
  });
});
