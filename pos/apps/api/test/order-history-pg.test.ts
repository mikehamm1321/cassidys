import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  CustomerOrderHistory,
  MenuDocumentInput,
  OrderSnapshot,
  RepeatPreview,
} from '@cassidys/contracts';
import { createDb, CustomerStore, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer order history and current-menu repeat preview', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menus: MenuStore, menu: MenuDocumentInput;
  let source: OrderSnapshot, target: OrderSnapshot, cancelled: OrderSnapshot, latestMenu: string;
  const clock = fakeClock('2026-11-08T20:00:00.000Z');
  const locationId = systemIdGen.next(),
    customerId = systemIdGen.next(),
    otherCustomer = systemIdGen.next(),
    foreignCustomer = systemIdGen.next();
  let key = 0;
  const post = (
    url: string,
    payload: object,
    headers = staff.cashier.headers,
    requestKey = `history-${++key}`,
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...headers, 'idempotency-key': requestKey },
    });
  const history = (suffix = '', id = customerId, headers = staff.cashier.headers) =>
    app.inject({ method: 'GET', url: `/v1/customers/${id}/orders${suffix}`, headers });
  const preview = (from = source, into = target, headers = staff.cashier.headers) =>
    post(
      `/v1/orders/${into.id}/repeat-preview`,
      { expectedRevision: into.revision, sourceOrderId: from.id },
      headers,
    );
  const draft = async (withFood: boolean, id = customerId) => {
    let response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: withFood
          ? [
              {
                lineId: 'original',
                itemId: 'pizza_cheese',
                variantId: 'large',
                quantity: 1,
                modifiers: [
                  { modifierId: 'pepperoni', action: 'ADD', portion: 'LEFT', quantity: 1 },
                ],
                note: 'Cut into squares',
              },
            ]
          : [],
        couponCodes: [],
        ...(withFood
          ? {
              manualDiscount: { kind: 'AMOUNT', cents: 100, reason: 'Synthetic one-time approval' },
            }
          : {}),
      },
    });
    expect(response.statusCode).toBe(201);
    const created = response.json<OrderSnapshot>();
    response = await post(`/v1/orders/${created.id}/revise`, {
      expectedRevision: created.revision,
      events: [{ type: 'CustomerSelected', selection: { customerId: id, customerVersion: 1 } }],
    });
    expect(response.statusCode).toBe(200);
    return response.json<OrderSnapshot>();
  };
  const submit = async (order: OrderSnapshot) => {
    const response = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: order.revision,
    });
    expect(response.statusCode).toBe(200);
    return response.json<OrderSnapshot>();
  };
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_history'),
    });
    await resetAndMigrate(db);
    const foreign = systemIdGen.next();
    for (const id of [locationId, foreign])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id === locationId ? 'history_api' : id,
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    menus = new MenuStore(db, clock, systemIdGen);
    menu = placeholderMenuInput(locationId);
    menu.hours = {};
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'history_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
    const crm = new CustomerStore(db, clock, systemIdGen);
    for (const id of [customerId, otherCustomer, foreignCustomer])
      await crm.save({
        id,
        locationId: id === foreignCustomer ? foreign : locationId,
        expectedVersion: 0,
        key: `fixture-${id}`,
        actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
        details: {
          name: 'Synthetic history profile',
          notes: 'Private CRM note',
          phones: [
            {
              id: systemIdGen.next(),
              label: 'Shared household',
              number: '+18315550101',
              primary: true,
            },
          ],
          addresses: [],
          flags: [],
        },
      });
    source = await submit(await draft(true));
    cancelled = await submit(await draft(true));
    const cancel = await post(
      `/v1/orders/${cancelled.id}/cancel`,
      { expectedRevision: cancelled.revision, reason: 'Synthetic cancellation' },
      staff.owner.headers,
    );
    expect(cancel.statusCode).toBe(200);
    cancelled = cancel.json<OrderSnapshot>();
    await submit(await draft(true, otherCustomer));
    target = await draft(false);
    // Publish a later price after both the historical order and empty target pinned the old menu.
    const pizza = menu.items.find((item) => item.id === 'pizza_cheese');
    const large = pizza?.variants.find((variant) => variant.id === 'large');
    if (!large) throw new Error('Missing fixture variant');
    large.priceCents = 1899;
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    latestMenu = (await menus.publish(locationId)).id;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('isolates private history, excludes drafts, includes cancellations and paginates tied timestamps without duplicates', async () => {
    expect((await history('', customerId, {})).statusCode).toBe(401);
    expect((await history('', foreignCustomer)).statusCode).toBe(404);
    expect((await history('?limit=51')).statusCode).toBe(400);
    expect((await history(`?beforeId=${source.id}`)).statusCode).toBe(400);
    const response = await history('?limit=1');
    expect(response.statusCode).toBe(200);
    const first = response.json<CustomerOrderHistory>();
    expect(first.orders.map((order) => order.id)).toEqual([cancelled.id]);
    expect(first.orders[0]?.fulfillmentStatus).toBe('CANCELLED');
    const cursor = first.nextCursor;
    expect(cursor).not.toBeNull();
    const next = await history(
      `?limit=1&beforeCreatedAt=${encodeURIComponent(cursor?.createdAt ?? '')}&beforeId=${cursor?.id ?? ''}`,
    );
    expect(next.statusCode).toBe(200);
    expect(next.json<CustomerOrderHistory>().orders.map((order) => order.id)).toEqual([source.id]);
    expect(next.json<CustomerOrderHistory>().nextCursor).toBeNull();
    expect(JSON.stringify(first)).not.toContain('Private CRM');
    expect(JSON.stringify(first)).not.toContain('Shared household');
  });
  it.each([
    ['2026-11-08T20:00:00.010000Z', '2026-11-08T20:00:00.005000Z'],
    ['2026-11-08T20:00:00.010002Z', '2026-11-08T20:00:00.010001Z'],
  ])('paginates using exact stored timestamps when snapshots differ (%s)', async (newer, older) => {
    await db
      .updateTable('orders')
      .set({ created_at: newer })
      .where('id', '=', cancelled.id)
      .execute();
    await db.updateTable('orders').set({ created_at: older }).where('id', '=', source.id).execute();
    try {
      const firstResponse = await history('?limit=1');
      expect(firstResponse.statusCode).toBe(200);
      const first = firstResponse.json<CustomerOrderHistory>();
      expect(first.orders.map((order) => order.id)).toEqual([cancelled.id]);
      expect(first.nextCursor).toEqual({ createdAt: newer, id: cancelled.id });
      const secondResponse = await history(
        `?limit=1&beforeCreatedAt=${encodeURIComponent(first.nextCursor?.createdAt ?? '')}&beforeId=${first.nextCursor?.id ?? ''}`,
      );
      expect(secondResponse.statusCode).toBe(200);
      const second = secondResponse.json<CustomerOrderHistory>();
      expect(second.orders.map((order) => order.id)).toEqual([source.id]);
      expect(second.nextCursor).toBeNull();
    } finally {
      for (const original of [source, cancelled])
        await db
          .updateTable('orders')
          .set({ created_at: original.createdAt })
          .where('id', '=', original.id)
          .execute();
    }
  });
  it('previews exact meal selections at current prices without copying old discounts or changing either order', async () => {
    const response = await preview();
    expect(response.statusCode).toBe(200);
    const result = response.json<RepeatPreview>();
    expect(result.menuVersionId).toBe(latestMenu);
    expect(result.menuVersionId).not.toBe(target.menuVersionId);
    expect(result.cart.lines[0]).toMatchObject({
      lineId: 'repeat-1',
      quantity: 1,
      modifiers: source.cart.lines[0]?.modifiers,
      note: 'Cut into squares',
    });
    expect(result.cart.manualDiscount).toBeUndefined();
    expect(result.cart.couponCodes).toEqual([]);
    // Old: 1599 + 100 half topping - 100 manual = 1599; now 1899 + 100 = 1999.
    expect(result.previousQuote.totalCents).toBe(1599);
    expect(result.quote).toMatchObject({ ok: true, totalCents: 1999 });
    expect(result.totalChangeCents).toBe(400);
    expect(result.lineChanges[0]).toEqual({
      lineId: 'repeat-1',
      previousCents: 1599,
      currentCents: 1999,
      changeCents: 400,
    });
    expect(result.notices.join(' ')).toMatch(/discount/i);
    // Owner 2026-11-24: free items are named on the driver's receipt only. The cashier reads
    // these notices on the repeat review; they say what is recalculated and name no free item.
    expect(result.notices).toContain('Current prices, tax and fees are recalculated by the hub.');
    expect(result.notices.join(' ')).not.toMatch(/complimentary|free|ranch/i);
    expect((await preview()).json<RepeatPreview>().previewHash).toBe(result.previewHash);
    for (const old of [source, target]) {
      const current = await app.inject({
        method: 'GET',
        url: `/v1/orders/${old.id}`,
        headers: staff.cashier.headers,
      });
      expect(current.json()).toEqual(old);
    }
  });
  it('refuses cancelled sources, wrong customers, nonempty targets and stale target revisions', async () => {
    expect((await preview(cancelled)).statusCode).toBe(409);
    expect((await preview(source, source)).statusCode).toBe(409);
    expect((await preview(source, { ...target, revision: 999 })).statusCode).toBe(409);
    const other = await draft(false, otherCustomer);
    expect((await preview(source, other)).statusCode).toBe(404);
    expect((await preview(source, await draft(true))).statusCode).toBe(409);
    expect((await preview({ ...source, id: systemIdGen.next() })).statusCode).toBe(404);
  });
  it('preserves split sections and line notes while requiring a new coupon decision', async () => {
    let split = await draft(true);
    const sections = {
      style: 'HALVES',
      parts: [
        {
          portion: 'LEFT',
          itemId: 'pizza_cheese',
          modifiers: [{ modifierId: 'pepperoni', action: 'EXTRA', portion: 'WHOLE', quantity: 1 }],
        },
        { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
      ],
    };
    const revised = await post(`/v1/orders/${split.id}/revise`, {
      expectedRevision: split.revision,
      events: [
        {
          type: 'LineChanged',
          lineId: 'original',
          line: { ...split.cart.lines[0], modifiers: [], sections },
        },
        { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } },
        { type: 'AdjustmentApplied', adjustment: { kind: 'COUPON', code: 'TENOFF' } },
      ],
    });
    expect(revised.statusCode, revised.body).toBe(200);
    split = await submit(revised.json<OrderSnapshot>());
    const response = await preview(split);
    expect(response.statusCode).toBe(200);
    const repeated = response.json<RepeatPreview>();
    expect(repeated.quote.ok).toBe(true);
    expect(repeated.cart.lines[0]?.sections).toEqual(sections);
    expect(repeated.cart.lines[0]?.note).toBe('Cut into squares');
    expect(
      repeated.previousQuote.adjustments.some((adjustment) => adjustment.kind === 'COUPON'),
    ).toBe(true);
    expect(repeated.cart.couponCodes).toEqual([]);
    expect(repeated.notices.join(' ')).toMatch(/coupons.*not carried/i);
  });
  it('enforces CRM permission even for an authenticated kitchen employee', async () => {
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    try {
      expect((await history()).statusCode).toBe(403);
      expect((await preview()).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('employees')
        .set({ role_id: 'CASHIER' })
        .where('id', '=', staff.cashier.employeeId)
        .execute();
    }
  });
  const repeatEvent = (reviewed: RepeatPreview) => ({
    type: 'PreviousOrderRepeated',
    sourceOrderId: reviewed.sourceOrderId,
    sourceRevision: reviewed.sourceRevision,
    menuVersionId: reviewed.menuVersionId,
    previewHash: reviewed.previewHash,
    cart: reviewed.cart,
  });
  it('confirms the reviewed repeat once, reprices the empty draft on the current menu and keeps the source unchanged', async () => {
    const empty = await draft(false);
    const reviewed = (await preview(source, empty)).json<RepeatPreview>();
    const body = { expectedRevision: empty.revision, events: [repeatEvent(reviewed)] };
    const response = await post(
      `/v1/orders/${empty.id}/revise`,
      body,
      staff.cashier.headers,
      'repeat-once',
    );
    expect(response.statusCode, response.body).toBe(200);
    const repeated = response.json<OrderSnapshot>();
    expect(repeated.cart).toEqual(reviewed.cart);
    expect(repeated.quote).toEqual(reviewed.quote);
    expect(repeated.menuVersionId).toBe(reviewed.menuVersionId);
    expect(repeated.customer).toEqual(empty.customer);
    expect(repeated.fulfillment).toEqual(empty.fulfillment);
    expect(repeated.fulfillmentStatus).toBe('DRAFT');
    expect(repeated.paymentStatus).toBe('UNPAID');
    expect(
      (
        await post(`/v1/orders/${empty.id}/revise`, body, staff.cashier.headers, 'repeat-once')
      ).json(),
    ).toEqual(repeated);
    expect((await post(`/v1/orders/${empty.id}/revise`, body)).statusCode).toBe(409);
    const events = await db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', empty.id)
      .where('type', '=', 'PreviousOrderRepeated')
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual(repeatEvent(reviewed));
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${source.id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    ).toEqual(source);
  });
  it('rejects forged repeat carts and mixed event batches without changing the target', async () => {
    const empty = await draft(false),
      reviewed = (await preview(source, empty)).json<RepeatPreview>();
    const event = repeatEvent(reviewed);
    const forged = {
      ...event,
      cart: { ...event.cart, lines: event.cart.lines.map((line) => ({ ...line, quantity: 99 })) },
    };
    expect(
      (
        await post(`/v1/orders/${empty.id}/revise`, {
          expectedRevision: empty.revision,
          events: [forged],
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await post(`/v1/orders/${empty.id}/revise`, {
          expectedRevision: empty.revision,
          events: [event, { type: 'CustomerSelected', selection: null }],
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${empty.id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    ).toEqual(empty);
  });
  it('refuses a changed source or target after preview and leaves the repeat unapplied', async () => {
    let previous = await submit(await draft(true));
    const empty = await draft(false),
      reviewed = (await preview(previous, empty)).json<RepeatPreview>();
    const changed = await post(`/v1/orders/${previous.id}/revise`, {
      expectedRevision: previous.revision,
      events: [
        {
          type: 'LineChanged',
          lineId: 'original',
          line: { ...previous.cart.lines[0], note: 'New source instructions' },
        },
      ],
    });
    expect(changed.statusCode).toBe(200);
    previous = changed.json<OrderSnapshot>();
    const response = await post(`/v1/orders/${empty.id}/revise`, {
      expectedRevision: empty.revision,
      events: [repeatEvent(reviewed)],
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'REPEAT_PREVIEW_CHANGED' } });
    const fresh = (await preview(previous, empty)).json<RepeatPreview>();
    const targetChange = await post(`/v1/orders/${empty.id}/revise`, {
      expectedRevision: empty.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', note: 'New pickup instructions' },
        },
      ],
    });
    expect(targetChange.statusCode).toBe(200);
    const stale = await post(`/v1/orders/${empty.id}/revise`, {
      expectedRevision: empty.revision,
      events: [repeatEvent(fresh)],
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'ORDER_REVISION_CONFLICT' } });
    expect(
      await db
        .selectFrom('order_events')
        .select('id')
        .where('order_id', '=', empty.id)
        .where('type', '=', 'PreviousOrderRepeated')
        .execute(),
    ).toHaveLength(0);
  });
  it('allows only one concurrent repeat of the same empty draft', async () => {
    const empty = await draft(false),
      reviewed = (await preview(source, empty)).json<RepeatPreview>();
    const body = { expectedRevision: empty.revision, events: [repeatEvent(reviewed)] };
    const results = await Promise.all([
      post(`/v1/orders/${empty.id}/revise`, body),
      post(`/v1/orders/${empty.id}/revise`, body),
    ]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect(
      await db
        .selectFrom('order_events')
        .select('id')
        .where('order_id', '=', empty.id)
        .where('type', '=', 'PreviousOrderRepeated')
        .execute(),
    ).toHaveLength(1);
  });
  it('requires a fresh review when the published menu changes after preview', async () => {
    const empty = await draft(false),
      reviewed = (await preview(source, empty)).json<RepeatPreview>();
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    const response = await post(`/v1/orders/${empty.id}/revise`, {
      expectedRevision: empty.revision,
      events: [repeatEvent(reviewed)],
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'REPEAT_PREVIEW_CHANGED' } });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${empty.id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    ).toEqual(empty);
  });
  it('reports an unavailable historical modifier without dropping it or offering a usable total', async () => {
    const topping = menu.modifiers.find((modifier) => modifier.id === 'pepperoni');
    if (!topping) throw new Error('Missing topping fixture');
    topping.active = false;
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    const response = await preview();
    expect(response.statusCode).toBe(200);
    const result = response.json<RepeatPreview>();
    expect(result.cart.lines[0]?.modifiers).toEqual(source.cart.lines[0]?.modifiers);
    expect(result.quote).toMatchObject({ ok: false, errors: [{ code: 'MODIFIER_UNAVAILABLE' }] });
    expect(result.totalChangeCents).toBeNull();
    expect(result.lineChanges[0]?.currentCents).toBeNull();
  });
});
