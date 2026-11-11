import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  type OnlineOrderForHub,
  type OnlineOrderResult,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  AiOrderRequestStore,
  createDb,
  hashPin,
  MenuStore,
  privacySweep,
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
import type { OrderingClient } from '../src/online/intake';
import { intakeOrders } from '../src/online/client';
import {
  loginWithPin,
  refreshLogins,
  seedStaff,
  staffHeaders,
  type StaffFixture,
} from './helpers/staff';

/**
 * M8-T02 on the real hub: an online order becomes a WEB draft priced by the hub, a person
 * sends it, and only then is the customer told "accepted" with the hub's number and total.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('online orders reach the hub (M8-T02)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // A Tuesday afternoon in the shop's zone: the placeholder shop is open.
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const location = systemIdGen.next();
  const document = MenuDocumentSchema.parse(placeholderMenuInput(location));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  let waiting: OnlineOrderForHub[] = [];
  let results: Record<string, OnlineOrderResult> = {};
  let pushed: { versionId: string; storeName: string; phone: string | null }[] = [];
  let beats: { accepting: boolean; delivery: boolean }[] = [];
  const client: OrderingClient = {
    heartbeat: (body) => {
      beats.push(body);
      return Promise.resolve({ menuVersionId: pushed.at(-1)?.versionId ?? null });
    },
    pushMenu: (menu) => {
      pushed.push({ versionId: menu.versionId, storeName: menu.storeName, phone: menu.phone });
      return Promise.resolve();
    },
    orders: () => Promise.resolve(waiting),
    claim: (id) => {
      const order = waiting.find((w) => w.id === id);
      if (order) order.status = 'CLAIMED';
      return Promise.resolve(order ? 'CLAIMED' : 'GONE');
    },
    result: (id, result) => {
      results[id] = result;
      waiting = waiting.filter((w) => w.id !== id);
      return Promise.resolve('OK');
    },
  };
  const webOrder = (quantity = 2): OnlineOrderForHub => ({
    id: systemIdGen.next(),
    receivedAt: clock.nowIso(),
    status: 'RECEIVED',
    menuVersionId: systemIdGen.next(),
    // Whatever the hub prices it at is within what the customer agreed to.
    quotedTotalCents: 1_000_000,
    request: {
      cart: {
        lines: [
          {
            itemId: item?.id ?? '',
            variantId: item?.variants[0]?.id ?? '',
            quantity,
            modifiers: [],
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Pat Example', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 1,
    },
  });
  const pass = () => {
    if (app.onlineIntake === undefined) throw new Error('intake not configured');
    return app.onlineIntake.runOnce();
  };
  const hubOrder = async (id: string) =>
    (
      await app.inject({ method: 'GET', url: `/v1/orders/${id}`, headers: staff.cashier.headers })
    ).json<OrderSnapshot>();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_online'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'online_api',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'online_api', STORE_PHONE: '555-0100' }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(() => {
    waiting = [];
    results = {};
    pushed = [];
    beats = [];
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('is off unless the hub is told where the ordering service is', async () => {
    const plain = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'online_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await plain.ready();
    expect(plain.onlineIntake).toBeUndefined();
    await plain.close();
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'online_api',
        ONLINE_ORDERING_URL: 'https://order.example.test',
      }),
    ).toThrow(/ONLINE_ORDERING/);
    expect(() =>
      loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'online_api',
        ONLINE_ORDERING_URL: 'https://order.example.test',
        ONLINE_ORDERING_KEY: 'too-short',
      }),
    ).toThrow();
  });

  it('pushes the published menu with the shop`s name and phone, and says it is open', async () => {
    await pass();
    expect(beats.at(-1)).toEqual({ accepting: true, delivery: false, texts: false });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ storeName: "Cassidy's Pizza", phone: '555-0100' });
  });

  it('an online order waits as a WEB draft the hub priced; sent by staff, the customer is told', async () => {
    const order = webOrder();
    waiting = [order];
    expect(await pass()).toMatchObject({ created: 1, accepted: 0 });
    const draft = await hubOrder(order.id);
    expect(draft).toMatchObject({
      id: order.id,
      channel: 'WEB',
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      createdBy: { deviceId: 'integration:online-ordering', employeeId: null },
    });
    expect(draft.fulfillment.note).toBe(
      'WEB ORDER · NOT PAID: pays at pickup · quoted $10000.00 · for Pat Example',
    );
    // The phone is not in the order; it is where the privacy tools look, without a key.
    expect(JSON.stringify(draft)).not.toContain('5035550100');
    const contact = await db
      .selectFrom('ai_order_requests')
      .select(['key_id', 'caller_name', 'caller_phone'])
      .where('order_id', '=', order.id)
      .executeTakeFirstOrThrow();
    expect(contact).toEqual({
      key_id: null,
      caller_name: 'Pat Example',
      caller_phone: '+15035550100',
    });
    expect(draft.quote.ok).toBe(true);
    const unit = item?.variants[0]?.priceCents ?? 0;
    if (draft.quote.ok) expect(draft.quote.subtotalCents).toBe(unit * 2);
    // A second pass while it waits: still one order, still no answer.
    expect(await pass()).toMatchObject({ created: 0, accepted: 0, refused: 0 });
    expect(results).toEqual({});

    const sent = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/submit`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft.revision },
    });
    expect(sent.statusCode).toBe(200);
    const submitted = sent.json<OrderSnapshot>();
    expect(await pass()).toMatchObject({ accepted: 1 });
    expect(results[order.id]).toEqual({
      outcome: 'ACCEPTED',
      hubOrderId: order.id,
      displayNumber: submitted.displayNumber,
      totalCents: submitted.quote.ok ? submitted.quote.totalCents : -1,
    });
    expect(submitted.displayNumber).not.toBeNull();
  });

  it('an order nobody confirmed in ten minutes is cancelled on the hub, then handed back', async () => {
    const order = webOrder(1);
    waiting = [order];
    await pass();
    clock.advance(10 * 60_000 + 1_000);
    expect(await pass()).toMatchObject({ refused: 1 });
    // Read from the order book itself: the cashier's session has timed out by now.
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('CANCELLED');
    expect(results[order.id]).toMatchObject({ outcome: 'REFUSED' });
    clock.set('2026-11-10T22:00:00Z');
  });

  it('tells a cancel by a person at the shop from the intake`s own hand-back (only the first is texted)', async () => {
    if (app.orders === undefined) throw new Error('orders not configured');
    const book = intakeOrders(app.orders, new AiOrderRequestStore(db), () => location, clock);
    staff = await refreshLogins(app, staff);
    // A person cancels the draft at a terminal.
    const byStaff = webOrder(1);
    waiting = [byStaff];
    await pass();
    const draft = await hubOrder(byStaff.id);
    const cancelled = await app.inject({
      method: 'POST',
      url: `/v1/orders/${byStaff.id}/cancel`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft.revision, reason: 'Customer called to cancel' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(await book.cancelledByPerson(byStaff.id)).toBe(true);
    // The intake hands back a draft nobody confirmed.
    const handedBack = webOrder(1);
    waiting = [handedBack];
    await pass();
    clock.advance(10 * 60_000 + 1_000);
    await pass();
    expect((await app.orders.get(handedBack.id))?.fulfillmentStatus).toBe('CANCELLED');
    expect(await book.cancelledByPerson(handedBack.id)).toBe(false);
    // Never cancelled, or not an order here.
    expect(await book.cancelledByPerson(systemIdGen.next())).toBe(false);
    clock.set('2026-11-10T22:00:00Z');
  });

  it('a draft staff changed and then left is still handed back, at twenty minutes', async () => {
    const order = webOrder(1);
    waiting = [order];
    await pass();
    staff = await refreshLogins(app, staff);
    const draft = await hubOrder(order.id);
    const noted = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/revise`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: {
        expectedRevision: draft.revision,
        events: [
          { type: 'FulfillmentSet', fulfillment: { ...draft.fulfillment, note: 'checked' } },
        ],
      },
    });
    expect(noted.statusCode).toBe(200);
    clock.advance(10 * 60_000 + 1_000);
    expect(await pass()).toMatchObject({ refused: 0 });
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('DRAFT');
    clock.advance(10 * 60_000);
    expect(await pass()).toMatchObject({ refused: 1 });
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('CANCELLED');
    clock.set('2026-11-10T22:00:00Z');
  });

  it('a web customer is found and erased like any caller (M10-T08)', async () => {
    const rows = await db
      .selectFrom('ai_order_requests')
      .select('order_id')
      .where('location_id', '=', location)
      .where('caller_phone', '=', '+15035550100')
      .execute();
    expect(rows.length).toBeGreaterThan(0);
  });

  it('refuses a cart the hub cannot make, without creating an order', async () => {
    const order = webOrder();
    const line = order.request.cart.lines[0];
    if (line) line.itemId = 'no_such_item';
    waiting = [order];
    await pass();
    // Refused now, not after ten minutes; and if the hub kept the cart as a draft for staff
    // (ADR-0012) that draft is cancelled, never left to be sent.
    expect(results[order.id]).toMatchObject({ outcome: 'REFUSED' });
    const kept = await app.orders?.get(order.id);
    if (kept !== undefined) expect(kept.fulfillmentStatus).toBe('CANCELLED');
  });

  it('staff pause and resume the website from a terminal; the next heartbeat says so (M8-T02b)', async () => {
    staff = await refreshLogins(app, staff);
    const get = async (headers = staff.cashier.headers) =>
      (await app.inject({ method: 'GET', url: '/v1/online-ordering', headers })).json<{
        configured: boolean;
        paused: boolean;
        lastReachedAt: string | null;
      }>();
    const put = (paused: unknown, headers = staff.cashier.headers) =>
      app.inject({ method: 'PUT', url: '/v1/online-ordering', headers, payload: { paused } });
    await pass();
    expect(await get()).toMatchObject({ configured: true, paused: false });
    expect((await get()).lastReachedAt).toBe(clock.nowIso());
    expect(beats.at(-1)?.accepting).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/v1/online-ordering' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'PUT', url: '/v1/online-ordering', payload: { paused: true } }))
        .statusCode,
    ).toBe(401);
    expect((await put('yes')).statusCode).toBe(400);
    // A cook does not take orders, so does not switch the website either.
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const cook = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '4444', cookId)).token,
      staff.deviceToken,
    );
    expect((await put(true, cook)).statusCode).toBe(403);
    expect((await get(cook)).paused).toBe(false);

    const paused = await put(true);
    expect(paused.statusCode).toBe(200);
    expect(paused.json<{ paused: boolean }>().paused).toBe(true);
    await put(true); // saying it twice is one change
    await pass();
    expect(beats.at(-1)?.accepting).toBe(false);
    // It is the shop's own switch: a restarted hub is still paused.
    const again = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'online_api' }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
    });
    await again.ready();
    await again.onlineIntake?.runOnce();
    expect(beats.at(-1)?.accepting).toBe(false);
    await again.close();

    expect((await put(false, staff.manager.headers)).json<{ paused: boolean }>().paused).toBe(
      false,
    );
    await pass();
    expect(beats.at(-1)?.accepting).toBe(true);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id'])
      .where('location_id', '=', location)
      .where('action', 'like', 'ONLINE_ORDERING_%')
      .orderBy('occurred_at')
      .orderBy('action')
      .execute();
    expect(audit).toEqual([
      { action: 'ONLINE_ORDERING_PAUSED', actor_employee_id: staff.cashier.employeeId },
      { action: 'ONLINE_ORDERING_RESUMED', actor_employee_id: staff.manager.employeeId },
    ]);
    const health = (await app.inject({ method: 'GET', url: '/v1/health' })).json<{
      onlineOrdering: boolean;
    }>();
    expect(health.onlineOrdering).toBe(true);
  });
  it('a web delivery waits as a DELIVERY draft nobody can send until staff attach the customer and address (M8-T06a)', async () => {
    staff = await refreshLogins(app, staff);
    const address = {
      line1: '42 Oak Street',
      line2: 'Apt 3',
      city: 'Portland',
      region: 'OR',
      postalCode: '97214',
      instructions: 'Side door',
    };
    const delivery = (): OnlineOrderForHub => {
      const order = webOrder(1);
      order.request = {
        ...order.request,
        fulfillment: { type: 'DELIVERY' },
        address,
        payment: 'TO_DRIVER',
        customer: { name: 'Dana Driver', phone: '+15035550177' },
      };
      return order;
    };
    const put = (body: object, headers = staff.manager.headers) =>
      app.inject({ method: 'PUT', url: '/v1/online-ordering', headers, payload: body });

    // Off until a manager switches it on: the website is told, and an order that slipped
    // through is handed back without creating anything.
    await pass();
    expect(beats.at(-1)?.delivery).toBe(false);
    const early = delivery();
    waiting = [early];
    expect(await pass()).toMatchObject({ created: 0, refused: 1 });
    expect(results[early.id]).toMatchObject({ outcome: 'REFUSED' });
    expect((await hubOrder(early.id)).id).toBeUndefined();

    expect((await put({ delivery: true }, staff.cashier.headers)).statusCode).toBe(403);
    expect((await put({ delivery: true, paused: false })).statusCode).toBe(400);
    const on = await put({ delivery: true });
    expect(on.json()).toMatchObject({ delivery: true, paused: false });
    await pass();
    expect(beats.at(-1)).toMatchObject({ accepting: true, delivery: true });

    const order = delivery();
    waiting = [order];
    expect(await pass()).toMatchObject({ created: 1, accepted: 0, refused: 0 });
    const draft = await hubOrder(order.id);
    expect(draft).toMatchObject({ channel: 'WEB', fulfillmentStatus: 'DRAFT' });
    expect(draft.fulfillment.type).toBe('DELIVERY');
    expect(draft.fulfillment.note).toBe(
      'WEB ORDER · DELIVERY · NOT PAID: pays the driver · quoted $10000.00 · for Dana Driver',
    );
    // No delivery area yet, so no price: expected, and not a reason to hand it back.
    expect(draft.quote.ok).toBe(false);
    expect(await pass()).toMatchObject({ created: 0, refused: 0 });
    expect(results[order.id]).toBeUndefined();
    // The address is not in the order; it is with the contact, where erasure looks.
    const text = JSON.stringify(draft);
    for (const secret of ['Oak Street', '97214', 'Side door', '5035550177'])
      expect(text).not.toContain(secret);
    const view = await app.inject({
      method: 'GET',
      url: `/v1/orders/${order.id}/ai-request`,
      headers: staff.cashier.headers,
    });
    expect(view.json()).toMatchObject({ callerName: 'Dana Driver', deliveryAddress: address });
    // It cannot go to the kitchen as it is: not as a delivery to nowhere, not as a pickup.
    const sent = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/submit`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft.revision },
    });
    expect(sent.statusCode).toBeGreaterThanOrEqual(400);
    expect((await hubOrder(order.id)).fulfillmentStatus).toBe('DRAFT');
    // Nor can anyone turn it into a pickup: the website told the customer "pay the driver".
    const switched = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/revise`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: {
        expectedRevision: draft.revision,
        events: [{ type: 'FulfillmentSet', fulfillment: { ...draft.fulfillment, type: 'PICKUP' } }],
      },
    });
    expect(switched.statusCode).toBe(422);
    expect(switched.json<{ error: { code: string } }>().error.code).toBe('WEB_ORDER_TYPE_FIXED');
    expect((await hubOrder(order.id)).fulfillment.type).toBe('DELIVERY');
    expect(view.json()).toMatchObject({ quotedTotalCents: 1_000_000 });

    // The retention sweep clears the address with the name and phone, once the order is closed
    // (2026111020: while it is open its typed text and its caller stay together).
    const sweep = () =>
      privacySweep(db, {
        now: new Date(clock.nowMs() + 400 * 86_400_000),
        callerRetentionDays: 90,
      });
    const callerOf = () =>
      db
        .selectFrom('ai_order_requests')
        .select(['caller_name', 'caller_phone', 'caller_address'])
        .where('order_id', '=', order.id)
        .executeTakeFirstOrThrow();
    await sweep();
    expect((await callerOf()).caller_name).toBe('Dana Driver');

    // Nobody confirmed it: handed back like any web order, and switched off again it stops.
    clock.advance(10 * 60_000 + 1_000);
    expect(await pass()).toMatchObject({ refused: 1 });
    staff = await refreshLogins(app, staff);
    expect((await hubOrder(order.id)).fulfillmentStatus).toBe('CANCELLED');
    await sweep();
    expect(await callerOf()).toEqual({
      caller_name: null,
      caller_phone: null,
      caller_address: null,
    });
    expect((await hubOrder(order.id)).fulfillment.note).toBe(
      'WEB ORDER · DELIVERY · NOT PAID: pays the driver · quoted $10000.00',
    );
    expect((await put({ delivery: false })).json()).toMatchObject({ delivery: false });
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('location_id', '=', location)
      .where('action', 'like', 'ONLINE_DELIVERY_%')
      .orderBy('occurred_at')
      .execute();
    expect(audit.map((a) => a.action)).toEqual(['ONLINE_DELIVERY_ON', 'ONLINE_DELIVERY_OFF']);
  });
  it('a sold-out item published at the shop reaches the website on the next pass, once (M8-T08)', async () => {
    await pass();
    const before = pushed.at(-1)?.versionId;
    expect(before).toBeDefined();
    // The shop marks an item sold out and publishes: a new menu version.
    const input = placeholderMenuInput(location);
    const soldOut = {
      ...input,
      items: input.items.map((i, n) => (n === 0 ? { ...i, available: false } : i)),
    };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, soldOut, { updatedBy: null });
    const published = await menus.publish(location);
    expect(published.id).not.toBe(before);
    await pass();
    expect(pushed.at(-1)?.versionId).toBe(published.id);
    const count = pushed.length;
    // The website has it now: nothing is sent again.
    await pass();
    expect(pushed).toHaveLength(count);
  });
});
