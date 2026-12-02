import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ManagerOverrideResponse, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { createDb, CustomerStore, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping order lifecycle tests');
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe.skipIf(baseUrl === undefined)('order lifecycle and display numbers (M3-T03/T04)', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  // 21:30 Pacific on Saturday 7 Nov (store open until 23:30): business date 2026-11-07.
  const clock = fakeClock('2026-11-08T05:30:00.000Z');
  const locationId = systemIdGen.next();
  let n = 0;
  const key = () => `lc-${++n}`;

  const post = (
    url: string,
    payload: object,
    who: keyof Pick<StaffFixture, 'owner' | 'manager' | 'cashier'> = 'cashier',
  ) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': key() },
      payload,
    });
  const draft = async (fulfillment: object = { type: 'PICKUP' }): Promise<OrderSnapshot> => {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      // Q-67: staff pickup and dine-in orders are sent with a customer who has a phone.
      ...((fulfillment as { type?: string }).type === 'DELIVERY'
        ? {}
        : { customer: await defaultCustomer(db, locationId, staff) }),
      fulfillment,
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<OrderSnapshot>();
  };
  const submit = async (o: OrderSnapshot): Promise<OrderSnapshot> => {
    const res = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
  };
  const step = (
    o: OrderSnapshot,
    action: string,
    who: 'owner' | 'manager' | 'cashier' = 'cashier',
  ) => post(`/v1/orders/${o.id}/fulfillment`, { expectedRevision: o.revision, action }, who);

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_lifecycle');
    db = createDb({
      connectionString: url,
      max: 16,
      applicationName: 'cassidys-api-lifecycle-test',
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'lifecycle_api',
        name: 'Lifecycle API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    const fixture = placeholderMenuInput(locationId);
    fixture.delivery = {
      feeTaxable: false,
      zones: [
        {
          id: 'zone_a',
          name: 'Synthetic postal zone',
          feeCents: 300,
          minimumSubtotalCents: 1500,
          shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
        },
      ],
    };
    await menus.saveDraft(locationId, fixture, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'lifecycle_api',
        SESSION_IDLE_SECONDS: '3600',
      }),
      db,
      clock,
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  beforeEach(async () => {
    staff = await refreshLogins(app, staff);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('submits a draft: ACCEPTED, re-priced at the moment of sale, numbered for the business date', async () => {
    const d = await draft();
    expect(d.displayNumber).toBeNull();
    const s = await submit(d);
    expect(s.revision).toBe(2);
    expect(s.fulfillmentStatus).toBe('ACCEPTED');
    expect(s.displayNumber).toBe(1);
    expect(s.businessDate).toBe('2026-11-07');
    expect(s.submittedAt).toBe(clock.now().toISOString());
    expect(QuoteOkSchema.parse(s.quote).totalCents).toBe(QuoteOkSchema.parse(d.quote).totalCents);

    const second = await submit(await draft());
    expect(second.displayNumber).toBe(2);

    const stale = await post(`/v1/orders/${s.id}/submit`, { expectedRevision: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<ErrorBody>().error.code).toBe('ORDER_REVISION_CONFLICT');
    const twice = await post(`/v1/orders/${s.id}/submit`, { expectedRevision: s.revision });
    expect(twice.statusCode).toBe(409);
    expect(twice.json<ErrorBody>().error.code).toBe('ILLEGAL_TRANSITION');

    const events = await db
      .selectFrom('order_events')
      .select(['seq', 'type', 'employee_id', 'device_id'])
      .where('order_id', '=', s.id)
      .orderBy('seq')
      .execute();
    // Q-67: the draft names its customer when it is created, in the same first revision.
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'OrderDrafted'],
      [2, 'CustomerAssigned'],
      [3, 'OrderSubmitted'],
    ]);
    expect(events[2]).toMatchObject({
      employee_id: staff.cashier.employeeId,
      device_id: staff.deviceId,
    });
  });

  it('gives twelve concurrent submits twelve different numbers', async () => {
    const drafts = await Promise.all(Array.from({ length: 12 }, () => draft()));
    const results = await Promise.all(
      drafts.map((d) => post(`/v1/orders/${d.id}/submit`, { expectedRevision: d.revision })),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array<number>(12).fill(200));
    const numbers = results
      .map((r) => r.json<OrderSnapshot>().displayNumber)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(new Set(numbers).size).toBe(12);
    expect(numbers[0]).toBe(3);
    expect(numbers[11]).toBe(14);
    const counter = await db
      .selectFrom('order_counters')
      .select(['business_date', 'last_number'])
      .where('location_id', '=', locationId)
      .execute();
    expect(counter).toEqual([{ business_date: '2026-11-07', last_number: 14 }]);
  });

  it('numbers restart after the business-day cutoff', async () => {
    clock.advanceMinutes(15 * 60); // 12:30 Pacific on Sunday 8 Nov (opens at noon) → 2026-11-08
    staff = await refreshLogins(app, staff); // the 12 h session cap has passed
    const s = await submit(await draft());
    expect(s.businessDate).toBe('2026-11-08');
    expect(s.displayNumber).toBe(1);
  });

  it('walks pickup to the end, refusing the wrong steps, the wrong people and completion before payment', async () => {
    const s = await submit(await draft());
    const served = await step(s, 'SERVED');
    expect(served.statusCode).toBe(409);
    expect(served.json<ErrorBody>().error.code).toBe('ILLEGAL_TRANSITION'); // not READY yet
    const fired = (await step(s, 'FIRE')).json<OrderSnapshot>();
    expect(fired.fulfillmentStatus).toBe('IN_PRODUCTION');
    // The quoted total is kept on lifecycle steps (no re-pricing).
    expect(fired.pricedAt).toBe(s.pricedAt);

    const bumpByCashier = await step(fired, 'READY');
    expect(bumpByCashier.statusCode).toBe(403);
    expect(bumpByCashier.json<ErrorBody>().error.details).toMatchObject({
      permission: 'KITCHEN_BUMP',
    });
    const ready = (await step(fired, 'READY', 'manager')).json<OrderSnapshot>();
    expect(ready.fulfillmentStatus).toBe('READY');

    const wrongType = await step(ready, 'SERVED');
    expect(wrongType.statusCode).toBe(409);
    expect(wrongType.json<ErrorBody>().error.code).toBe('WRONG_FULFILLMENT_TYPE');
    const pickedUp = (await step(ready, 'PICKED_UP')).json<OrderSnapshot>();
    expect(pickedUp.fulfillmentStatus).toBe('PICKED_UP');

    const unpaid = await step(pickedUp, 'COMPLETED');
    expect(unpaid.statusCode).toBe(409);
    expect(unpaid.json<ErrorBody>().error.code).toBe('PAYMENT_REQUIRED');

    const lateEdit = await post(`/v1/orders/${pickedUp.id}/revise`, {
      expectedRevision: pickedUp.revision,
      events: [
        {
          type: 'LineAdded',
          line: { lineId: 'z', itemId: 'soda_can', variantId: 'regular', modifiers: [] },
        },
      ],
    });
    expect(lateEdit.statusCode).toBe(422);
    expect(lateEdit.json<ErrorBody>().error.details).toMatchObject({ code: 'ORDER_CLOSED' });
    const lateCancel = await post(
      `/v1/orders/${pickedUp.id}/cancel`,
      { expectedRevision: pickedUp.revision, reason: 'x' },
      'manager',
    );
    expect(lateCancel.statusCode).toBe(409);
  });

  it('needs a manager to void a line once the kitchen has it, by permission or by a spent override', async () => {
    const s = await submit(await draft());
    const fired = (await step(s, 'FIRE')).json<OrderSnapshot>();
    const voidEvent = { type: 'LineVoided', lineId: 'a', reason: 'dropped it' };

    const denied = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [voidEvent],
    });
    expect(denied.statusCode).toBe(403);
    // The refusal names the change a manager must approve (M6-T10d).
    const details = denied.json<ErrorBody>().error.details ?? {};
    expect(Object.keys(details).sort()).toEqual(['challenge', 'overridable', 'permission']);
    expect(details).toMatchObject({ permission: 'ORDER_VOID_SENT', overridable: true });
    expect(details['challenge']).toMatch(/^[0-9a-f]{64}$/);

    const approval = await post('/v1/auth/override', {
      pin: PINS.manager,
      permission: 'ORDER_VOID_SENT',
      reason: 'dropped it',
      challenge: details['challenge'],
    });
    expect(approval.statusCode).toBe(201);
    const { overrideId } = approval.json<ManagerOverrideResponse>();
    const voided = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [voidEvent],
      overrideId,
    });
    expect(voided.statusCode, voided.body).toBe(200);
    expect(voided.json<OrderSnapshot>().cart.lines).toEqual([]);
    expect(QuoteOkSchema.parse(voided.json<OrderSnapshot>().quote).totalCents).toBe(0);

    // The same approval cannot be spent twice (a manager adds the line: ORDER_EDIT_SENT).
    const readded = await post(
      `/v1/orders/${fired.id}/revise`,
      {
        expectedRevision: voided.json<OrderSnapshot>().revision,
        events: [
          {
            type: 'LineAdded',
            line: { lineId: 'b', itemId: 'soda_can', variantId: 'regular', modifiers: [] },
          },
        ],
      },
      'manager',
    );
    expect(readded.statusCode, readded.body).toBe(200);
    const again = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: readded.json<OrderSnapshot>().revision,
      events: [{ type: 'LineVoided', lineId: 'b', reason: 'again' }],
      overrideId,
    });
    expect(again.statusCode).toBe(403);
    const overrideRow = await db
      .selectFrom('manager_overrides')
      .select('consumed_at')
      .where('id', '=', overrideId)
      .executeTakeFirstOrThrow();
    expect(overrideRow.consumed_at).not.toBeNull();
  });

  it('note 11: an unpaid order the kitchen has is changed by a cashier with no manager; a void still needs one', async () => {
    const fired = (await step(await submit(await draft()), 'FIRE')).json<OrderSnapshot>();
    expect(fired.paymentStatus).toBe('UNPAID');
    const added = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [
        {
          type: 'LineAdded',
          line: { lineId: 'held', itemId: 'soda_can', variantId: 'regular', modifiers: [] },
        },
      ],
    });
    expect(added.statusCode, added.body).toBe(200);
    const afterAdd = added.json<OrderSnapshot>();
    const changed = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: afterAdd.revision,
      events: [
        {
          type: 'LineChanged',
          lineId: 'held',
          line: {
            lineId: 'held',
            itemId: 'soda_can',
            variantId: 'regular',
            modifiers: [],
            quantity: 3,
          },
        },
      ],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const voided = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: changed.json<OrderSnapshot>().revision,
      events: [{ type: 'LineVoided', lineId: 'a', reason: 'swap' }],
    });
    expect(voided.statusCode, voided.body).toBe(403);
    expect(voided.json<ErrorBody>().error.details).toMatchObject({ permission: 'ORDER_VOID_SENT' });
  });

  it('needs a manager to change a line once the kitchen has it and a payment is recorded; not before, and not for a note on the order', async () => {
    const added = {
      type: 'LineAdded',
      line: { lineId: 'late', itemId: 'soda_can', variantId: 'regular', modifiers: [] },
    };
    // Sent to the shop but not yet fired to the kitchen: a cashier still edits freely.
    const accepted = await submit(await draft());
    const early = await post(`/v1/orders/${accepted.id}/revise`, {
      expectedRevision: accepted.revision,
      events: [added],
    });
    expect(early.statusCode, early.body).toBe(200);

    const sent = (await step(early.json<OrderSnapshot>(), 'FIRE')).json<OrderSnapshot>();
    // Note 11: only an order with a payment recorded keeps the manager rule. Paid in full,
    // so the changes below keep the total (a line's note), as a paid order's must.
    const total = sent.quote.ok ? sent.quote.totalCents : 0;
    const paid = await post('/v1/tenders', {
      orderId: sent.id,
      expectedRevision: sent.revision,
      tender: 'CASH',
      amountCents: total,
      tenderedCents: total,
    });
    expect(paid.statusCode, paid.body).toBe(201);
    const fired = { ...sent, revision: paid.json<{ orderRevision: number }>().orderRevision };
    const noted = (lineId: string, note: string) => ({
      type: 'LineChanged',
      lineId,
      line: {
        lineId,
        itemId: 'soda_can',
        variantId: 'regular',
        modifiers: [],
        quantity: 1,
        note,
      },
    });
    const change = noted('late', 'no ice');
    for (const event of [noted('late', 'cold'), change]) {
      const denied = await post(`/v1/orders/${fired.id}/revise`, {
        expectedRevision: fired.revision,
        events: [event],
      });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json<ErrorBody>().error.details).toMatchObject({
        permission: 'ORDER_EDIT_SENT',
        overridable: true,
      });
    }
    // A void and an add together would need two approvals: refused up front.
    const both = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [change, { type: 'LineVoided', lineId: 'a', reason: 'swap' }],
    });
    expect(both.statusCode).toBe(422);
    expect(both.json<ErrorBody>().error.code).toBe('APPROVAL_BATCH_INVALID');

    // One approval is good for exactly the change it names.
    const refusal = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [change],
    });
    const challenge = refusal.json<ErrorBody>().error.details?.['challenge'];
    // A cashier's PIN approves nothing.
    const self = await post('/v1/auth/override', {
      pin: PINS.cashier,
      permission: 'ORDER_EDIT_SENT',
      reason: 'customer wants two',
      challenge,
    });
    expect(self.statusCode).toBe(403);
    const approval = await post('/v1/auth/override', {
      pin: PINS.manager,
      permission: 'ORDER_EDIT_SENT',
      reason: 'customer wants two',
      challenge,
    });
    expect(approval.statusCode).toBe(201);
    const { overrideId } = approval.json<ManagerOverrideResponse>();
    const other = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [noted('late', 'sneaked in')],
      overrideId,
    });
    expect(other.statusCode).toBe(403);
    const changed = await post(`/v1/orders/${fired.id}/revise`, {
      expectedRevision: fired.revision,
      events: [change],
      overrideId,
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const after = changed.json<OrderSnapshot>();
    expect(after.cart.lines.find((l) => l.lineId === 'late')?.note).toBe('no ice');

    // A manager's own session needs no approval.
    const byManager = await post(
      `/v1/orders/${fired.id}/revise`,
      {
        expectedRevision: after.revision,
        events: [noted('late', 'extra cold')],
      },
      'manager',
    );
    expect(byManager.statusCode, byManager.body).toBe(200);
  });

  it('spends a cancel approval only on the cancellation the manager approved (M6-T10d)', async () => {
    // Fired: since note 4 an order the kitchen never got needs no approval to cancel.
    const s = (await step(await submit(await draft()), 'FIRE')).json<OrderSnapshot>();
    const cancel = (reason: string, overrideId?: string) =>
      post(`/v1/orders/${s.id}/cancel`, {
        expectedRevision: s.revision,
        reason,
        ...(overrideId === undefined ? {} : { overrideId }),
      });
    const refused = await cancel('customer left');
    expect(refused.statusCode).toBe(403);
    const { challenge } = refused.json<ErrorBody>().error.details as { challenge: string };
    const approval = await post('/v1/auth/override', {
      pin: PINS.manager,
      permission: 'ORDER_CANCEL',
      reason: 'customer left',
      challenge,
    });
    const { overrideId } = approval.json<ManagerOverrideResponse>();
    // Another reason is another cancellation: refused, and the approval is kept.
    const other = await cancel('no reason given', overrideId);
    expect([other.statusCode, other.json<ErrorBody>().error.code]).toEqual([
      403,
      'APPROVAL_NOT_VALID',
    ]);
    const approved = await cancel('customer left', overrideId);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json<OrderSnapshot>().fulfillmentStatus).toBe('CANCELLED');
  });

  it('lets anyone discard a draft, or an unpaid order the kitchen never got, but only a manager cancel one the kitchen has, with a reason', async () => {
    const d = await draft();
    const discarded = await post(`/v1/orders/${d.id}/cancel`, {
      expectedRevision: d.revision,
      reason: 'customer left',
    });
    expect(discarded.statusCode).toBe(200);
    expect(discarded.json<OrderSnapshot>().fulfillmentStatus).toBe('CANCELLED');

    // Note 4 (owner, 2026-11-25): sent to the shop but never fired, nothing paid: no code.
    const accepted = await submit(await draft());
    const early = await post(`/v1/orders/${accepted.id}/cancel`, {
      expectedRevision: accepted.revision,
      reason: 'entered by mistake',
    });
    expect(early.statusCode, early.body).toBe(200);

    const s = (await step(await submit(await draft()), 'FIRE')).json<OrderSnapshot>();
    const cashier = await post(`/v1/orders/${s.id}/cancel`, {
      expectedRevision: s.revision,
      reason: 'duplicate',
    });
    expect(cashier.statusCode).toBe(403);
    expect(cashier.json<ErrorBody>().error.details).toMatchObject({ permission: 'ORDER_CANCEL' });
    const noReason = await post(
      `/v1/orders/${s.id}/cancel`,
      { expectedRevision: s.revision },
      'manager',
    );
    expect(noReason.statusCode).toBe(400);
    const manager = await post(
      `/v1/orders/${s.id}/cancel`,
      { expectedRevision: s.revision, reason: 'duplicate' },
      'manager',
    );
    expect(manager.statusCode).toBe(200);
    const cancelled = manager.json<OrderSnapshot>();
    expect(cancelled.fulfillmentStatus).toBe('CANCELLED');
    expect(cancelled.displayNumber).toBe(s.displayNumber); // the number stays with the order
    const last = await db
      .selectFrom('order_events')
      .select(['type', 'payload', 'employee_id'])
      .where('order_id', '=', s.id)
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(last).toMatchObject({
      type: 'OrderCancelled',
      payload: { reason: 'duplicate' },
      employee_id: staff.manager.employeeId,
    });

    const list = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=CANCELLED',
      headers: staff.cashier.headers,
    });
    expect(list.json<{ orders: { id: string }[] }>().orders.map((o) => o.id)).toEqual(
      expect.arrayContaining([d.id, s.id]),
    );
  });

  it('routes delivery orders through out-for-delivery and delivered', async () => {
    const pending = await draft({ type: 'DELIVERY' });
    const customerId = systemIdGen.next(),
      addressId = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: key(),
      actor: { deviceId: staff.deviceId, employeeId: staff.cashier.employeeId },
      details: {
        name: 'Synthetic delivery lifecycle',
        notes: '',
        phones: [],
        flags: [],
        addresses: [
          {
            id: addressId,
            label: 'Home',
            line1: '1 Synthetic St',
            line2: '',
            instructions: '',
            city: 'Testville',
            region: 'CA',
            postalCode: '95076',
            country: 'US',
            primary: true,
          },
        ],
      },
    });
    const assigned = await post(`/v1/orders/${pending.id}/revise`, {
      expectedRevision: pending.revision,
      events: [
        { type: 'CustomerSelected', selection: { customerId, customerVersion: 1, addressId } },
      ],
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect(assigned.json<OrderSnapshot>().fulfillment.deliveryZoneId).toBe('zone_a');
    const s = await submit(assigned.json<OrderSnapshot>());
    const fired = (await step(s, 'FIRE')).json<OrderSnapshot>();
    const ready = (await step(fired, 'READY', 'manager')).json<OrderSnapshot>();
    const notPickup = await step(ready, 'PICKED_UP');
    expect(notPickup.json<ErrorBody>().error.code).toBe('WRONG_FULFILLMENT_TYPE');
    // Owner, 2026-11-22 (Q-83): by hand only with the dispatch right, and only once paid (an
    // unpaid one goes on a driver's run so its cash can be recorded).
    const byCashier = await step(ready, 'OUT_FOR_DELIVERY');
    expect(byCashier.statusCode).toBe(403);
    expect(byCashier.json<ErrorBody>().error.details).toMatchObject({
      permission: 'DELIVERY_DISPATCH',
    });
    const unpaid = await step(ready, 'OUT_FOR_DELIVERY', 'manager');
    expect(unpaid.json<ErrorBody>().error.code).toBe('DELIVERY_UNPAID_NEEDS_RUN');
    const paid = await post('/v1/tenders', {
      orderId: ready.id,
      expectedRevision: ready.revision,
      tender: 'CREDIT',
      amountCents: QuoteOkSchema.parse(ready.quote).totalCents,
    });
    expect(paid.statusCode, paid.body).toBe(201);
    const out = (
      await step({ ...ready, revision: ready.revision + 1 }, 'OUT_FOR_DELIVERY', 'manager')
    ).json<OrderSnapshot>();
    expect(out.fulfillmentStatus).toBe('OUT_FOR_DELIVERY');
    const delivered = (await step(out, 'DELIVERED', 'manager')).json<OrderSnapshot>();
    expect(delivered.fulfillmentStatus).toBe('DELIVERED');
    expect(QuoteOkSchema.parse(delivered.quote).fees.some((f) => f.kind === 'DELIVERY')).toBe(true);
  });
  it('returns actionable routing errors and deduplicates a successful kitchen fire over HTTP', async () => {
    const stationId = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: stationId,
        location_id: locationId,
        name: 'Test KDS',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    try {
      const order = await submit(await draft());
      const failed = await step(order, 'FIRE');
      expect(failed.statusCode).toBe(409);
      expect(failed.json<ErrorBody>().error.code).toBe('KITCHEN_ROUTING_INCOMPLETE');
      await db
        .insertInto('routing_rules')
        .values({
          id: systemIdGen.next(),
          location_id: locationId,
          station_id: stationId,
          target_type: 'ALL',
          target_id: null,
        })
        .execute();
      const headers = { ...staff.cashier.headers, 'idempotency-key': key() };
      const payload = { expectedRevision: order.revision, action: 'FIRE' };
      const first = await app.inject({
        method: 'POST',
        url: `/v1/orders/${order.id}/fulfillment`,
        headers,
        payload,
      });
      const replay = await app.inject({
        method: 'POST',
        url: `/v1/orders/${order.id}/fulfillment`,
        headers,
        payload,
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(replay.json()).toEqual(first.json());
      expect(
        await db
          .selectFrom('production_tickets')
          .selectAll()
          .where('order_id', '=', order.id)
          .execute(),
      ).toHaveLength(1);
    } finally {
      await db
        .updateTable('kitchen_stations')
        .set({ enabled: false })
        .where('id', '=', stationId)
        .execute();
    }
  });

  // Risk R-05 (playbook FT-09): a scheduled time that has already passed is refused when the
  // order is sent or re-timed (a draft may hold one while it is being fixed).
  it('refuses a scheduled time in the past when sending or re-timing', async () => {
    const at = (minutes: number) =>
      new Date(clock.now().getTime() + minutes * 60_000).toISOString();
    const past = await draft({ type: 'PICKUP', scheduledAt: at(-30) });
    const refused = await post(`/v1/orders/${past.id}/submit`, {
      expectedRevision: past.revision,
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<ErrorBody>().error.code).toBe('SCHEDULE_IN_PAST');

    const later = await submit(await draft({ type: 'PICKUP', scheduledAt: at(90) }));
    expect(later.fulfillmentStatus).toBe('ACCEPTED');
    const retime = await post(`/v1/orders/${later.id}/revise`, {
      expectedRevision: later.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', scheduledAt: at(-90) },
        },
      ],
    });
    expect(retime.statusCode).toBe(422);
    expect(retime.json<ErrorBody>().error.code).toBe('SCHEDULE_IN_PAST');

    // The grace is one minute: 30 seconds late still sends, 2 minutes late does not.
    const justLate = await submit(await draft({ type: 'PICKUP', scheduledAt: at(-0.5) }));
    expect(justLate.fulfillmentStatus).toBe('ACCEPTED');
    const tooLate = await draft({ type: 'PICKUP', scheduledAt: at(-2) });
    expect(
      (await post(`/v1/orders/${tooLate.id}/submit`, { expectedRevision: tooLate.revision }))
        .statusCode,
    ).toBe(422);
    // (Changing only the type once the time has passed: schedule-past-pg.test.ts, where no
    // scheduler runs to fire the order first.)
  });

  // Risk R-02 (playbook PZ-18, PM-06): a fully comped order owes nothing, so it settles as
  // COMPED when sent and can be completed; it owes again if a later edit adds money.
  it('settles a $0 order as comped when sent, and owes again when an edit adds money', async () => {
    const d = await draft();
    const comp = await post(
      `/v1/orders/${d.id}/revise`,
      {
        expectedRevision: d.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'PERCENT', bps: 10_000, reason: 'Make-good for a late order' },
            },
          },
        ],
      },
      'manager',
    );
    expect(comp.statusCode, comp.body).toBe(200);
    const comped = comp.json<OrderSnapshot>();
    expect(comped.quote.ok && comped.quote.totalCents).toBe(0);
    expect(comped.paymentStatus).toBe('UNPAID'); // a draft is not settled
    const sent = await submit(comped);
    expect(sent.paymentStatus).toBe('COMPED');

    // A later edit that adds money makes it owe again.
    const more = await post(
      `/v1/orders/${sent.id}/revise`,
      {
        expectedRevision: sent.revision,
        events: [{ type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } }],
      },
      'manager',
    );
    expect(more.statusCode, more.body).toBe(200);
    expect(more.json<OrderSnapshot>().paymentStatus).toBe('UNPAID');
    const again = await post(
      `/v1/orders/${sent.id}/revise`,
      {
        expectedRevision: more.json<OrderSnapshot>().revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'PERCENT', bps: 10_000, reason: 'Make-good for a late order' },
            },
          },
        ],
      },
      'manager',
    );
    expect(again.json<OrderSnapshot>().paymentStatus).toBe('COMPED');

    const fired = (await step(again.json<OrderSnapshot>(), 'FIRE')).json<OrderSnapshot>();
    const ready = (await step(fired, 'READY', 'manager')).json<OrderSnapshot>();
    const pickedUp = (await step(ready, 'PICKED_UP')).json<OrderSnapshot>();
    const done = await step(pickedUp, 'COMPLETED');
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json<OrderSnapshot>()).toMatchObject({
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'COMPED',
    });
  });

  // Risk R-03 (playbook PZ-10, CH-03): an item 86'd after the order was started is refused
  // at Send, naming it, even though the order keeps the prices it started with.
  it('refuses to send an item 86’d since the order was started, then sends once it is back', async () => {
    const d = await draft();
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, locationId, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [
          {
            lineId: 'p',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [{ modifierId: 'pepperoni' }],
          },
        ],
        couponCodes: [],
      },
    });
    const withTopping = created.json<OrderSnapshot>();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    const setAvailable = async (available: boolean, ids = ['pizza_cheese']) => {
      const latest = await menus.getLatestPublished(locationId);
      if (latest === undefined) throw new Error('no menu');
      const doc = structuredClone(latest.document);
      for (const item of doc.items) if (ids.includes(item.id)) item.available = available;
      for (const m of doc.modifiers) if (ids.includes(m.id)) m.available = available;
      const draftNow = await menus.getDraft(locationId);
      await menus.saveDraft(locationId, doc, {
        ...(draftNow === undefined ? {} : { expectedRevision: draftNow.revision }),
        updatedBy: null,
      });
      await menus.publish(locationId);
    };
    await setAvailable(false);
    try {
      const refused = await post(`/v1/orders/${d.id}/submit`, { expectedRevision: d.revision });
      expect(refused.statusCode).toBe(422);
      const error = refused.json<ErrorBody>().error;
      expect(error.code).toBe('ITEM_UNAVAILABLE');
      expect(error.message).toMatch(/no longer available/);
    } finally {
      await setAvailable(true);
    }
    expect((await submit(d)).fulfillmentStatus).toBe('ACCEPTED');

    // A topping 86'd since: refused by name.
    await setAvailable(false, ['pepperoni']);
    try {
      const refused = await post(`/v1/orders/${withTopping.id}/submit`, {
        expectedRevision: withTopping.revision,
      });
      expect(refused.statusCode).toBe(422);
      expect(refused.json<ErrorBody>().error.message).toMatch(/^Pepperoni is no longer available/);
    } finally {
      await setAvailable(true, ['pepperoni']);
    }
  });
});
