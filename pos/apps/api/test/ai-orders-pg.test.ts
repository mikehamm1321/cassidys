import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiClarificationSchema,
  AiOrderResponseSchema,
  AiStoreStatusSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  IntegrationKeyStore,
  MenuStore,
  OrderStore,
  resetAndMigrate,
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
import { ApiError } from '../src/errors';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('AI phone order routes (M7-T03b)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  let agentKeyId = '';
  let webKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_orders'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_orders',
        name: 'AI orders',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    const keys = new IntegrationKeyStore(db);
    const agent = await keys.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Phone agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    agentKey = agent.key;
    agentKeyId = agent.row.id;
    webKey = (
      await keys.create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Web shop',
        scope: 'web-orders',
        now: clock.now(),
      })
    ).key;
    app = buildApp({
      // Many orders on a frozen clock: pacing is tested in ai-limits-pg (R-13).
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_orders',
        AI_ORDER_CREATES_PER_MINUTE: '1000',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const order = (externalOrderId: string, quantity = 1) => ({
    externalOrderId,
    caller: { name: 'Dana', phone: '+1 831 555 0100' },
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity }] },
  });
  const create = (body: unknown, idempotencyKey: string, key = agentKey) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': key, 'idempotency-key': idempotencyKey },
      payload: body as Record<string, unknown>,
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  it('creates a hub-priced AI order that waits for staff, and a retry answers the same order', async () => {
    const first = await create(order('call-1001'), 'call-1001');
    expect(first.statusCode).toBe(201);
    const created = AiOrderResponseSchema.parse(first.json());
    expect(created).toMatchObject({
      externalOrderId: 'call-1001',
      revision: 1,
      status: 'WAITING_FOR_STAFF',
      quote: { ok: true },
    });
    const retry = await create(order('call-1001'), 'call-1001');
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(AiOrderResponseSchema.parse(retry.json()).orderId).toBe(created.orderId);

    // The hub's order: an AI_PHONE draft, made by the integration, not a person.
    const stored = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${created.orderId}`,
        headers: staff.owner.headers,
      })
    ).json<OrderSnapshot>();
    expect(stored).toMatchObject({
      channel: 'AI_PHONE',
      fulfillmentStatus: 'DRAFT',
      createdBy: { deviceId: `integration:${agentKeyId}`, employeeId: null },
    });
    expect(stored.fulfillment.note).toContain('Dana');
    // The phone never reaches tickets: it lives with the AI request, not in the note.
    expect(stored.fulfillment.note).toBe('AI phone order for Dana');
    const request = await db
      .selectFrom('ai_order_requests')
      .selectAll()
      .where('order_id', '=', created.orderId)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      key_id: agentKeyId,
      external_order_id: 'call-1001',
      caller_name: 'Dana',
      caller_phone: '+18315550100', // stored in the customer form (M10-T08)
    });
    // Nothing reached the kitchen: no production ticket for a waiting AI order.
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', created.orderId)
        .execute(),
    ).toEqual([]);
  });

  it('keeps two agents apart even when they use the same call id', async () => {
    const other = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Second agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    const mine = AiOrderResponseSchema.parse(
      (await create(order('call-2000'), 'call-2000')).json(),
    );
    const theirs = await create(order('call-2000'), 'call-2000', other.key);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
    expect(AiOrderResponseSchema.parse(theirs.json()).orderId).not.toBe(mine.orderId);
  });

  it('refuses a changed order under the same id and a key that does not match the id', async () => {
    await create(order('call-1002'), 'call-1002');
    const changed = await create(order('call-1002', 3), 'call-1002');
    expect(changed.statusCode).toBe(422);
    const mismatch = await create(order('call-1003'), 'call-other');
    expect([mismatch.statusCode, code(mismatch)]).toEqual([400, 'AI_ORDER_ID_MISMATCH']);
  });

  it('never accepts prices from the agent', async () => {
    const priced = {
      ...order('call-1004'),
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, priceCents: 1 }],
      },
    };
    const withTotal = { ...order('call-1005'), totalCents: 1 };
    for (const [body, id] of [
      [priced, 'call-1004'],
      [withTotal, 'call-1005'],
    ] as const) {
      const res = await create(body, id);
      expect(res.statusCode).toBe(400);
    }
  });

  it('quotes without storing anything, with suggestions for an unknown item', async () => {
    const before = await db.selectFrom('orders').select('id').execute();
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: {
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [{ itemId: 'breadstick', variantId: 'regular', quantity: 1 }] },
      },
    });
    expect(quote.statusCode).toBe(200);
    const result = quote.json<{ ok: boolean; errors?: { suggestions?: string[] }[] }>();
    expect(result.ok).toBe(false);
    expect(result.errors?.[0]?.suggestions).toContain('breadsticks');
    expect(await db.selectFrom('orders').select('id').execute()).toHaveLength(before.length);
  });

  it('explains every cart it cannot price with a question and options for the caller (M7-T04)', async () => {
    interface Explained {
      errors: { code: string }[];
      clarifications: unknown[];
    }
    // Quote: the failed quote carries the clarifications.
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: {
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [{ itemId: 'bread_sticks', variantId: 'regular', quantity: 1 }] },
      },
    });
    const quoted = quote.json<Explained>();
    const [ask] = quoted.clarifications.map((c) => AiClarificationSchema.parse(c));
    expect(ask).toMatchObject({
      code: 'ITEM_UNKNOWN',
      path: 'lines.0.itemId',
      fix: 'replace',
      options: [{ id: 'breadsticks', name: 'Breadsticks' }],
    });
    expect(ask?.ask).toContain('Breadsticks');

    // Create: 422 with the same explanation, and nothing stored.
    const before = await db.selectFrom('orders').select('id').execute();
    const bad = {
      ...order('call-7000'),
      cart: { lines: [{ itemId: 'bread_sticks', variantId: 'regular', quantity: 1 }] },
    };
    const refused = await create(bad, 'call-7000');
    expect([refused.statusCode, code(refused)]).toEqual([422, 'ORDER_NOT_PRICEABLE']);
    const created = refused.json<{ error: { details: Explained } }>().error.details;
    expect(AiClarificationSchema.parse(created.clarifications[0])).toMatchObject({
      code: 'ITEM_UNKNOWN',
      path: 'lines.0.itemId',
      fix: 'replace',
      options: [{ id: 'breadsticks' }],
    });
    expect(await db.selectFrom('orders').select('id').execute()).toHaveLength(before.length);
    // A refused cart stored nothing, so the corrected cart follows under the same call id.
    const fixed = await create(order('call-7000'), 'call-7000');
    expect(fixed.statusCode).toBe(201);
    expect(fixed.headers['idempotent-replayed']).toBeUndefined();

    // Revise: paths point into the cart the agent sent, even when the hub keeps the lines
    // in another order (the kept line first, the new one after it).
    const waiting = AiOrderResponseSchema.parse(
      (await create(order('call-7001'), 'call-7001')).json(),
    );
    // A newer menu sells large breadsticks, but the order is priced with its own menu
    // version, so the explanation must come from that version too.
    const newer = placeholderMenuInput(location);
    const sticks = newer.items.find((i) => i.id === 'breadsticks');
    if (sticks === undefined) throw new Error('no breadsticks in the placeholder menu');
    sticks.variants = [
      ...sticks.variants,
      { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 899 },
    ];
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, newer, { updatedBy: null });
    await menus.publish(location);
    const revise = await post(
      `/v1/integrations/ai-orders/${waiting.orderId}/revise`,
      {
        expectedRevision: waiting.revision,
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            { itemId: 'breadsticks', variantId: 'large', quantity: 1 },
            { lineId: 'ai-1', itemId: 'breadsticks', variantId: 'regular', quantity: 1 },
          ],
        },
      },
      'rev-7001',
    );
    expect([revise.statusCode, code(revise)]).toEqual([422, 'ORDER_NOT_PRICEABLE']);
    const revised = revise.json<{ error: { details: Explained } }>().error.details;
    expect(revised.clarifications.map((c) => AiClarificationSchema.parse(c))).toMatchObject([
      {
        code: 'VARIANT_UNKNOWN',
        path: 'lines.0.variantId',
        fix: 'replace',
        options: [{ id: 'regular' }],
      },
    ]);
    // The caller picks Regular: the corrected revise goes through under the same key.
    const corrected = await post(
      `/v1/integrations/ai-orders/${waiting.orderId}/revise`,
      {
        expectedRevision: waiting.revision,
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            { itemId: 'breadsticks', variantId: 'regular', quantity: 1 },
            { lineId: 'ai-1', itemId: 'breadsticks', variantId: 'regular', quantity: 1 },
          ],
        },
      },
      'rev-7001',
    );
    expect(corrected.statusCode).toBe(200);
  });

  it('never takes discounts, coupons, cart totals, empty carts, delivery or an overlong note', async () => {
    const base = order('call-3000');
    const refused = [
      {
        ...base,
        cart: {
          ...base.cart,
          manualDiscount: { kind: 'PERCENT', bps: 10_000, reason: 'manager ok' },
        },
      },
      { ...base, cart: { ...base.cart, couponCodes: ['SAVE5'] } },
      { ...base, cart: { ...base.cart, totalCents: 0 } },
      { ...base, cart: { lines: [] } },
    ];
    for (const [i, body] of refused.entries()) {
      const id = `call-30${String(i)}`;
      const res = await create({ ...body, externalOrderId: id }, id);
      // Refused by the body schema, not by some other 400 (an id mismatch, say).
      expect([res.statusCode, code(res)]).toEqual([400, 'VALIDATION_FAILED']);
    }
    const delivery = await create(
      { ...base, externalOrderId: 'call-3010', fulfillment: { type: 'DELIVERY' } },
      'call-3010',
    );
    expect([delivery.statusCode, code(delivery)]).toEqual([422, 'AI_FULFILLMENT_NOT_SUPPORTED']);
    const long = await create(
      {
        ...base,
        externalOrderId: 'call-3011',
        fulfillment: { type: 'PICKUP', note: `peanut allergy ${'x'.repeat(470)}` },
      },
      'call-3011',
    );
    expect([long.statusCode, code(long)]).toEqual([400, 'AI_NOTE_TOO_LONG']);
    const discountQuote = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: { fulfillment: { type: 'PICKUP' }, cart: refused[0]?.cart },
    });
    expect(discountQuote.statusCode).toBe(400);
  });

  it('after the retry window, answers the same call id with the order as it stands, never a second one', async () => {
    const first = AiOrderResponseSchema.parse(
      (await create(order('call-4000'), 'call-4000')).json(),
    );
    // The idempotency record expires (24 h); the deterministic order id still guards.
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const late = await create(order('call-4000'), 'call-4000');
    expect(late.statusCode).toBe(200);
    expect(AiOrderResponseSchema.parse(late.json())).toMatchObject({
      orderId: first.orderId,
      status: 'WAITING_FOR_STAFF',
    });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const changed = await create(order('call-4000', 2), 'call-4000');
    expect([changed.statusCode, code(changed)]).toEqual([409, 'AI_ORDER_CHANGED']);
    // A crash before the request was recorded: only the same order is accepted.
    await db.deleteFrom('ai_order_requests').where('order_id', '=', first.orderId).execute();
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const changedAfterCrash = await create(order('call-4000', 2), 'call-4000');
    expect([changedAfterCrash.statusCode, code(changedAfterCrash)]).toEqual([
      409,
      'AI_ORDER_CHANGED',
    ]);
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const sameAfterCrash = await create(order('call-4000'), 'call-4000');
    expect(sameAfterCrash.statusCode).toBe(200);
    expect(
      await db.selectFrom('orders').select('id').where('id', '=', first.orderId).execute(),
    ).toHaveLength(1);
  });

  const post = (path: string, body: unknown, idempotencyKey: string, key = agentKey) =>
    app.inject({
      method: 'POST',
      url: path,
      headers: { 'x-api-key': key, 'idempotency-key': idempotencyKey },
      payload: body as Record<string, unknown>,
    });

  it('revises its own waiting order line by line at the revision it saw', async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-5000'), 'call-5000')).json(),
    );
    if (!created.quote.ok) throw new Error('quote failed');
    // The quote names each line, so the agent can change it later.
    const lineId = created.quote.lines[0]?.lineId;
    expect(lineId).toBe('ai-1');
    const revised = await post(
      `/v1/integrations/ai-orders/${created.orderId}/revise`,
      {
        expectedRevision: created.revision,
        fulfillment: { type: 'PICKUP', note: 'extra crispy' },
        cart: {
          lines: [
            { lineId, itemId: 'breadsticks', variantId: 'regular', quantity: 2 },
            { itemId: 'breadsticks', variantId: 'regular', quantity: 1 },
          ],
        },
      },
      'rev-5000-1',
    );
    expect(revised.statusCode).toBe(200);
    const after = AiOrderResponseSchema.parse(revised.json());
    expect(after).toMatchObject({
      orderId: created.orderId,
      externalOrderId: 'call-5000',
      status: 'WAITING_FOR_STAFF',
    });
    expect(after.revision).toBeGreaterThan(created.revision);
    if (!after.quote.ok) throw new Error('quote failed');
    expect(after.quote.lines.map((l) => [l.lineId, l.quantity])).toEqual([
      ['ai-1', 2],
      ['ai-2', 1],
    ]);
    const stored = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${created.orderId}`,
        headers: staff.owner.headers,
      })
    ).json<OrderSnapshot>();
    expect(stored.fulfillment.note).toBe('AI phone order for Dana · extra crispy');
    // A stale revision is refused; the agent re-reads and tries again.
    const stale = await post(
      `/v1/integrations/ai-orders/${created.orderId}/revise`,
      {
        expectedRevision: created.revision,
        fulfillment: { type: 'PICKUP' },
        cart: order('x').cart,
      },
      'rev-5000-2',
    );
    expect([stale.statusCode, code(stale)]).toEqual([409, 'ORDER_REVISION_CONFLICT']);
  });

  it("never touches another key's or a staff order, nor one staff already sent", async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-5100'), 'call-5100')).json(),
    );
    const other = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Other agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    const theirs = await post(
      `/v1/integrations/ai-orders/${created.orderId}/cancel`,
      { expectedRevision: created.revision, reason: 'caller hung up' },
      'cancel-5100-x',
      other.key,
    );
    expect([theirs.statusCode, code(theirs)]).toEqual([404, 'NOT_FOUND']);
    // Staff send it to the kitchen; the agent can no longer change it.
    const sent = await app.inject({
      method: 'POST',
      url: `/v1/orders/${created.orderId}/submit`,
      headers: { ...staff.owner.headers, 'idempotency-key': 'staff-submit-5100' },
      payload: { expectedRevision: created.revision },
    });
    expect(sent.statusCode).toBe(200);
    const late = await post(
      `/v1/integrations/ai-orders/${created.orderId}/cancel`,
      { expectedRevision: sent.json<OrderSnapshot>().revision, reason: 'caller hung up' },
      'cancel-5100',
    );
    expect([late.statusCode, code(late)]).toEqual([409, 'AI_ORDER_SENT']);
    // A refused discount stays refused on revise too.
    const fresh = AiOrderResponseSchema.parse(
      (await create(order('call-5101'), 'call-5101')).json(),
    );
    const discount = await post(
      `/v1/integrations/ai-orders/${fresh.orderId}/revise`,
      {
        expectedRevision: fresh.revision,
        fulfillment: { type: 'PICKUP' },
        cart: { ...order('x').cart, manualDiscount: { kind: 'PERCENT', bps: 10_000, reason: 'x' } },
      },
      'rev-5101',
    );
    expect([discount.statusCode, code(discount)]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('cancels its own waiting order once', async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-5200'), 'call-5200')).json(),
    );
    const cancel = (key: string, expectedRevision = created.revision, reason = 'caller hung up') =>
      post(
        `/v1/integrations/ai-orders/${created.orderId}/cancel`,
        { expectedRevision, reason },
        key,
      );
    // The stored reason carries a prefix; a reason that would overflow the event is refused.
    const tooLong = await cancel('cancel-5200-long', created.revision, 'x'.repeat(200));
    expect([tooLong.statusCode, code(tooLong)]).toEqual([400, 'VALIDATION_FAILED']);
    const done = await cancel('cancel-5200', created.revision, 'y'.repeat(184));
    expect(done.statusCode).toBe(200);
    const cancelled = AiOrderResponseSchema.parse(done.json());
    expect(cancelled.status).toBe('CANCELLED');
    expect(
      (await cancel('cancel-5200', created.revision, 'y'.repeat(184))).headers[
        'idempotent-replayed'
      ],
    ).toBe('true');
    const again = await cancel('cancel-5200-b', cancelled.revision);
    expect([again.statusCode, code(again)]).toEqual([409, 'AI_ORDER_CANCELLED']);
    // The order's events still read back (a too-long reason would have broken them forever).
    const events = await new OrderStore(db, clock, systemIdGen).events(created.orderId);
    expect(events.at(-1)?.event).toMatchObject({ type: 'OrderCancelled' });
  });

  it('stops changing an order once staff touched it, and a same-cart revise changes nothing', async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-5300'), 'call-5300')).json(),
    );
    const revise = (expectedRevision: number, key: string, quantity = 1) =>
      post(
        `/v1/integrations/ai-orders/${created.orderId}/revise`,
        {
          expectedRevision,
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [{ lineId: 'ai-1', itemId: 'breadsticks', variantId: 'regular', quantity }],
          },
        },
        key,
      );
    // The call id as a revise key does not collide with the create record.
    const same = await revise(created.revision, 'call-5300');
    expect(same.statusCode).toBe(200);
    expect(AiOrderResponseSchema.parse(same.json()).revision).toBe(created.revision);
    // A person adds a note at the counter: the draft is now under review.
    const staffEdit = await app.inject({
      method: 'POST',
      url: `/v1/orders/${created.orderId}/revise`,
      headers: { ...staff.owner.headers, 'idempotency-key': 'staff-note-5300' },
      payload: {
        expectedRevision: created.revision,
        events: [
          { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'checked by phone' } },
        ],
      },
    });
    expect(staffEdit.statusCode).toBe(200);
    const blocked = await revise(staffEdit.json<OrderSnapshot>().revision, 'rev-5300', 3);
    expect([blocked.statusCode, code(blocked)]).toEqual([409, 'AI_ORDER_IN_REVIEW']);
  });

  it('shows the caller to staff with customer access only (M7-T05)', async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-6000'), 'call-6000')).json(),
    );
    const view = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: `/v1/orders/${created.orderId}/ai-request`, headers });
    const owner = await view(staff.owner.headers);
    expect(owner.statusCode).toBe(200);
    expect(owner.json()).toEqual({
      externalOrderId: 'call-6000',
      callerName: 'Dana',
      callerPhone: '+18315550100',
      customerMatch: { status: 'NONE', names: [] },
    });
    // The agent's key cannot read it back, and a counter order has no AI request.
    expect((await view({ 'x-api-key': agentKey })).statusCode).toBe(401);
    const counter = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { ...staff.owner.headers, 'idempotency-key': 'counter-6000' },
      payload: { channel: 'COUNTER', fulfillment: { type: 'PICKUP' } },
    });
    const counterView = await app.inject({
      method: 'GET',
      url: `/v1/orders/${counter.json<OrderSnapshot>().id}/ai-request`,
      headers: staff.owner.headers,
    });
    expect(counterView.statusCode).toBe(404);

    // Staff without customer access (a cook) are refused, not shown an empty card.
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    try {
      const cook = await view(staff.cashier.headers);
      expect([cook.statusCode, code(cook)]).toEqual([403, 'PERMISSION_DENIED']);
    } finally {
      await db
        .updateTable('employees')
        .set({ role_id: 'CASHIER' })
        .where('id', '=', staff.cashier.employeeId)
        .execute();
    }

    // The queue asks the hub for AI drafts only, so busy counter drafts never push them out.
    const queue = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=DRAFT&channel=AI_PHONE&limit=500',
      headers: staff.owner.headers,
    });
    expect(queue.statusCode).toBe(200);
    const listed = queue.json<{ orders: { id: string; channel: string }[] }>().orders;
    expect(listed.map((o) => o.id)).toContain(created.orderId);
    expect(listed.every((o) => o.channel === 'AI_PHONE')).toBe(true);
    expect(listed.map((o) => o.id)).not.toContain(counter.json<OrderSnapshot>().id);
  });

  it('tells the agent whether the shop takes phone orders now (M7-T08)', async () => {
    const status = async (headers: Record<string, string> = { 'x-api-key': agentKey }) =>
      app.inject({ method: 'GET', url: '/v1/integrations/ai-orders/status', headers });
    // Wednesday 11:00 in the shop: open until 22:00.
    expect(AiStoreStatusSchema.parse((await status()).json())).toMatchObject({
      status: 'OPEN',
      acceptingOrders: true,
      closesAt: '22:00',
      message: "We're open until 10:00 PM.",
    });
    expect((await status({})).statusCode).toBe(401);

    // Closed on Wednesdays: the status and a quote's clarification both say when it opens.
    const menus = new MenuStore(db, clock, systemIdGen);
    const closed = placeholderMenuInput(location);
    closed.hours = { ...closed.hours, WED: [] };
    await menus.saveDraft(location, closed, { updatedBy: null });
    await menus.publish(location);
    try {
      const shut = AiStoreStatusSchema.parse((await status()).json());
      expect(shut).toMatchObject({
        status: 'CLOSED',
        acceptingOrders: false,
        opensAt: { day: 'THU', time: '11:00', inDays: 1 },
        message: "We're closed right now. We open tomorrow at 11:00 AM.",
      });
      expect(shut.closesAt).toBeUndefined();
      const quote = await app.inject({
        method: 'POST',
        url: '/v1/integrations/ai-orders/quote',
        headers: { 'x-api-key': agentKey },
        payload: {
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1 }] },
        },
      });
      const explained = quote
        .json<{ clarifications: unknown[] }>()
        .clarifications.map((c) => AiClarificationSchema.parse(c));
      expect(explained.find((c) => c.code === 'STORE_CLOSED')?.ask).toBe(shut.message);
    } finally {
      await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
      await menus.publish(location);
    }
  });

  it('says orders have stopped once the last-order time has passed, as the quote does (M7-T08)', async () => {
    const ask = () =>
      app.inject({
        method: 'GET',
        url: '/v1/integrations/ai-orders/status',
        headers: { 'x-api-key': agentKey },
      });
    // Wednesday 11:00 in the shop, open until 22:00, but orders stopped at 10:30.
    const menus = new MenuStore(db, clock, systemIdGen);
    const stopped = placeholderMenuInput(location);
    stopped.lastOrder = { WED: { allOrders: '10:30' } };
    await menus.saveDraft(location, stopped, { updatedBy: null });
    await menus.publish(location);
    try {
      const status = AiStoreStatusSchema.parse((await ask()).json());
      expect(status).toMatchObject({ status: 'CLOSED', acceptingOrders: false });
      expect(status.message).toMatch(/^We've stopped taking orders for tonight\./);
      const quote = await app.inject({
        method: 'POST',
        url: '/v1/integrations/ai-orders/quote',
        headers: { 'x-api-key': agentKey },
        payload: {
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1 }] },
        },
      });
      const explained = quote
        .json<{ clarifications: unknown[] }>()
        .clarifications.map((c) => AiClarificationSchema.parse(c));
      expect(explained.find((c) => c.code === 'STORE_CLOSED')?.ask).toBe(status.message);
    } finally {
      await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
      await menus.publish(location);
    }
  });

  it('attaches a customer on file only when the phone and the name both fit (M7-T06)', async () => {
    let n = 0;
    const customer = async (name: string, number: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/customers',
        headers: { ...staff.owner.headers, 'idempotency-key': `m7t06-customer-${String(++n)}` },
        payload: {
          id: systemIdGen.next(),
          details: { name, phones: [{ id: systemIdGen.next(), number, primary: true }] },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<{ customerId: string }>().customerId;
    };
    const dana = await customer('Dana Smith', '+18315550111');
    await customer('Robert Jones', '+18315550122');
    await customer('Pat Lee', '+18315550133');
    await customer('Sam Lee', '+18315550133');

    const call = async (id: string, caller: { name?: string; phone?: string }) => {
      const res = await create({ ...order(id), caller }, id);
      expect(res.statusCode, res.body).toBe(201);
      // The agent never hears about customer records.
      expect(res.body).not.toMatch(/Smith|Jones|Lee/);
      const created = AiOrderResponseSchema.parse(res.json());
      const stored = (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${created.orderId}`,
          headers: staff.owner.headers,
        })
      ).json<OrderSnapshot>();
      const view = (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${created.orderId}/ai-request`,
          headers: staff.owner.headers,
        })
      ).json<{ customerMatch: { status: string; names: string[] } }>();
      return { customerId: stored.customer?.customerId, match: view.customerMatch };
    };

    // One customer with this phone, and the name fits: attached, with the phone that matched.
    expect(await call('call-8001', { name: 'Dana', phone: '(831) 555-0111' })).toEqual({
      customerId: dana,
      match: { status: 'ATTACHED', names: ['Dana Smith'] },
    });
    // Another name on the same kind of match: staff decide.
    expect(await call('call-8002', { name: 'Mike', phone: '+1 831 555 0122' })).toEqual({
      customerId: undefined,
      match: { status: 'POSSIBLE', names: ['Robert Jones'] },
    });
    // A phone alone never attaches.
    expect((await call('call-8003', { phone: '831-555-0111' })).customerId).toBeUndefined();
    // Two customers share the phone: never guess, even when a name fits.
    expect(await call('call-8004', { name: 'Pat', phone: '8315550133' })).toEqual({
      customerId: undefined,
      match: { status: 'SEVERAL', names: ['Pat Lee', 'Sam Lee'] },
    });
    // No customer with this phone.
    expect((await call('call-8005', { name: 'Dana', phone: '+1 831 555 0199' })).match).toEqual({
      status: 'NONE',
      names: [],
    });

    // Best-effort: the record changed between the match and the write (as a staff edit
    // would make it). The order is still placed, without a customer, and the agent hears
    // nothing about customer records.
    const service = app.orders;
    if (service === undefined) throw new Error('no order service');
    const original = service.create.bind(service);
    service.create = (request, by, opts) =>
      opts?.customer === undefined
        ? original(request, by, opts)
        : Promise.reject(new ApiError(409, 'CUSTOMER_VERSION_CONFLICT', 'Customer changed'));
    try {
      // Not attached, so staff see the possible match and can attach it themselves.
      expect(await call('call-8006', { name: 'Dana', phone: '(831) 555-0111' })).toEqual({
        customerId: undefined,
        match: { status: 'POSSIBLE', names: ['Dana Smith'] },
      });
    } finally {
      service.create = original;
    }
  });

  // M10-T05 / R-10: the hub saved the agent's cancel but died before recording the answer;
  // the agent's retry, after the dead hub's claim lapsed, is told it is done.
  it('answers a replayed cancel the hub saved before it crashed as done', async () => {
    const created = AiOrderResponseSchema.parse(
      (await create(order('call-6100'), 'call-6100')).json(),
    );
    const body = { expectedRevision: created.revision, reason: 'caller hung up' };
    const url = `/v1/integrations/ai-orders/${created.orderId}/cancel`;
    expect((await post(url, body, 'cancel-6100')).statusCode).toBe(200);
    await db
      .updateTable('idempotency_keys')
      .set({ response_status: null, response_body: null, expires_at: new Date(0) })
      .where('key', '=', 'cancel-6100')
      .executeTakeFirstOrThrow();
    const replay = await post(url, body, 'cancel-6100');
    expect(replay.statusCode).toBe(200);
    expect(AiOrderResponseSchema.parse(replay.json())).toMatchObject({
      orderId: created.orderId,
      revision: created.revision + 1,
    });
  });

  it('needs an ai-orders key', async () => {
    const web = await create(order('call-1006'), 'call-1006', webKey);
    expect([web.statusCode, code(web)]).toEqual([403, 'INTEGRATION_SCOPE_DENIED']);
    const staffOnly = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { ...staff.owner.headers, 'idempotency-key': 'call-1007' },
      payload: order('call-1007'),
    });
    expect(staffOnly.statusCode).toBe(401);
  });
});
