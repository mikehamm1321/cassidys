import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CartLine, MenuDocumentInput, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

/**
 * Audit 2026-11-19, second wave: changes to an order the kitchen already has (A2-02), the
 * menu version a staff create may name (A2-03), which menu says what is in stock (A1-04),
 * and who decides "first order" (A1-08 / A2-05).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('order edits after the audit', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Thursday 19 November 2026, 12:00 PM in the shop (PST). The menu has no hours: always open.
  const clock = fakeClock('2026-11-19T20:00:00Z');
  const location = systemIdGen.next();
  type Who = 'manager' | 'cashier' | 'owner';
  const post = (url: string, payload: object, who: Who = 'manager') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': systemIdGen.next() },
      payload,
    });
  const later = async (minutes: number) => {
    clock.advance(minutes * 60_000);
    staff = await refreshLogins(app, staff);
  };
  const pizza: CartLine = {
    lineId: 'pz',
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
  };
  const bread = (lineId = 'gb'): CartLine => ({
    lineId,
    itemId: 'garlic_bread',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  });
  const ok = (res: { statusCode: number; body: string; json: () => unknown }): OrderSnapshot => {
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json() as OrderSnapshot;
  };
  async function draft(
    over: { fulfillment?: object; lines?: CartLine[]; extra?: object } = {},
  ): Promise<OrderSnapshot> {
    return ok(
      await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: over.fulfillment ?? { type: 'PICKUP' },
        cart: { lines: over.lines ?? [pizza], couponCodes: [] },
        ...over.extra,
      }),
    );
  }
  const submit = async (o: OrderSnapshot) =>
    ok(await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision }));
  const fire = async (o: OrderSnapshot) =>
    ok(
      await post(`/v1/orders/${o.id}/fulfillment`, {
        expectedRevision: o.revision,
        action: 'FIRE',
      }),
    );
  const revise = (o: OrderSnapshot, events: object[], who: Who = 'manager') =>
    post(`/v1/orders/${o.id}/revise`, { expectedRevision: o.revision, events }, who);
  /** Note 11: the manager rule on a sent order holds once a payment is recorded on it. */
  const pay = async (o: OrderSnapshot): Promise<OrderSnapshot> => {
    const total = o.quote.ok ? o.quote.totalCents : 0;
    const res = await post(
      '/v1/tenders',
      { orderId: o.id, expectedRevision: o.revision, tender: 'CREDIT', amountCents: total },
      'cashier',
    );
    expect(res.statusCode, res.body).toBe(201);
    return { ...o, revision: res.json<{ orderRevision: number }>().orderRevision };
  };
  const sell = (itemId: string, available: boolean) =>
    post(`/v1/menu/items/${itemId}/availability`, { available }).then((r) => ok(r));
  const latestMenuId = async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/menu',
      headers: staff.cashier.headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ menuVersionId: string }>().menuVersionId;
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_order_edits_audit'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'order_edits_audit',
        name: 'Order edits audit',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ orderRules: { requireCustomer: false } }),
      })
      .execute();
    const menu: MenuDocumentInput = cassidysMenuInput(location);
    menu.coupons = [
      ...(menu.coupons ?? []),
      {
        id: 'first5',
        code: 'FIRST5',
        description: '$5.00 off your first order',
        type: 'FIXED',
        amountCents: 500,
        firstOrderOnly: true,
      },
    ];
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'order_edits_audit' }),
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

  describe('A2-02: changing where or when on an order the kitchen has', () => {
    it('note 11: while nothing is paid, a cashier changes the type or table of a sent order freely', async () => {
      const sent = await fire(await submit(await draft()));
      const toDineIn = await revise(
        sent,
        [{ type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '4' } }],
        'cashier',
      );
      expect(toDineIn.statusCode, toDineIn.body).toBe(200);
    });

    it('a cashier needs a manager to change the order type or table once it is sent and paid', async () => {
      const sent = await pay(await fire(await submit(await draft())));
      expect(sent.fulfillmentStatus).toBe('IN_PRODUCTION');
      const toDineIn = await revise(
        sent,
        [{ type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '4' } }],
        'cashier',
      );
      expect(toDineIn.statusCode, toDineIn.body).toBe(403);
      expect(toDineIn.json<ErrorBody>().error.details).toMatchObject({
        permission: 'ORDER_EDIT_SENT',
        overridable: true,
      });
      const byManager = ok(
        await revise(sent, [
          { type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '4' } },
        ]),
      );
      const moveTable = await revise(
        byManager,
        [{ type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '9' } }],
        'cashier',
      );
      expect(moveTable.statusCode, moveTable.body).toBe(403);
    });

    it('a cashier needs a manager to change the scheduled time once it is sent and paid', async () => {
      const at = new Date(clock.now().getTime() + 3 * 3600_000).toISOString();
      const fired = await pay(
        await fire(await submit(await draft({ fulfillment: { type: 'PICKUP', scheduledAt: at } }))),
      );
      expect(fired.fulfillmentStatus).toBe('IN_PRODUCTION');
      const later = new Date(Date.parse(at) + 3600_000).toISOString();
      const moved = await revise(
        fired,
        [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', scheduledAt: later } }],
        'cashier',
      );
      expect(moved.statusCode, moved.body).toBe(403);
      expect(moved.json<ErrorBody>().error.details).toMatchObject({
        permission: 'ORDER_EDIT_SENT',
      });
    });

    it('a note on a sent order stays free for a cashier', async () => {
      const sent = await fire(await submit(await draft()));
      const noted = await revise(
        sent,
        [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'call on arrival' } }],
        'cashier',
      );
      expect(noted.statusCode, noted.body).toBe(200);
    });

    it('clearing the time on an accepted order for later sends it to the kitchen now', async () => {
      const at = new Date(clock.now().getTime() + 5 * 3600_000).toISOString();
      const accepted = await submit(
        await draft({ fulfillment: { type: 'PICKUP', scheduledAt: at } }),
      );
      expect(accepted.fulfillmentStatus).toBe('ACCEPTED');
      const asap = ok(
        await revise(
          accepted,
          [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } }],
          'cashier',
        ),
      );
      expect(asap.fulfillment.scheduledAt).toBeUndefined();
      expect(asap.fulfillmentStatus).toBe('IN_PRODUCTION');
      expect(asap.promise?.basis).toBe('BASE_PLUS_LOAD');
    });

    it('a sent order that changes type gets a new promise time', async () => {
      const sent = await fire(await submit(await draft()));
      const before = sent.promise?.calculatedAt;
      await later(7);
      const changed = ok(
        await revise(sent, [
          { type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '2' } },
        ]),
      );
      expect(changed.promise?.calculatedAt).not.toBe(before);
      expect(changed.promise?.calculatedAt).toBe(clock.now().toISOString());
    });
  });

  describe('A2-03: the menu version a staff create names', () => {
    it('an older menu version is refused; the current one is accepted', async () => {
      const old = await latestMenuId();
      await sell('sd_chips', false); // publishes a newer version
      await sell('sd_chips', true);
      const current = await latestMenuId();
      expect(current).not.toBe(old);
      const stale = await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        menuVersionId: old,
        cart: { lines: [pizza], couponCodes: [] },
      });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.json<ErrorBody>().error).toMatchObject({
        code: 'MENU_VERSION_STALE',
        message: 'The menu has changed. Reload and try again.',
      });
      const fresh = await draft({ extra: { menuVersionId: current } });
      expect(fresh.menuVersionId).toBe(current);
    });
  });

  describe('A1-04: what is in stock is read from the latest menu', () => {
    it('an item back in stock since the order started can be added to it', async () => {
      await sell('garlic_bread', false);
      try {
        const open = await draft();
        await sell('garlic_bread', true);
        const added = await revise(open, [{ type: 'LineAdded', line: bread() }], 'cashier');
        expect(added.statusCode, added.body).toBe(200);
      } finally {
        await sell('garlic_bread', true);
      }
    });

    it('an item 86`d since a sent order started cannot be added to it', async () => {
      const sent = await fire(await submit(await draft()));
      await sell('garlic_bread', false);
      try {
        const added = await revise(sent, [{ type: 'LineAdded', line: bread() }]);
        expect(added.statusCode, added.body).toBe(422);
        expect(added.json<ErrorBody>().error.code).toBe('ITEM_UNAVAILABLE');
      } finally {
        await sell('garlic_bread', true);
      }
    });

    it('an item 86`d since is refused even when the order already has one', async () => {
      const sent = await fire(await submit(await draft({ lines: [pizza, bread('gb1')] })));
      await sell('garlic_bread', false);
      try {
        const added = await revise(sent, [{ type: 'LineAdded', line: bread('gb2') }]);
        expect(added.statusCode, added.body).toBe(422);
        expect(added.json<ErrorBody>().error.code).toBe('ITEM_UNAVAILABLE');
        // The food already sold is untouched: a note still goes through.
        const noted = await revise(sent, [
          { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'extra napkins' } },
        ]);
        expect(noted.statusCode, noted.body).toBe(200);
      } finally {
        await sell('garlic_bread', true);
      }
    });

    it('a draft whose untouched line was 86`d since can still take other changes', async () => {
      const open = await draft({ lines: [pizza, bread('gb1')] });
      await sell('garlic_bread', false);
      try {
        const more = await revise(open, [{ type: 'LineAdded', line: { ...pizza, lineId: 'pz2' } }]);
        expect(more.statusCode, more.body).toBe(200);
        // ...and Send still names it.
        const send = await post(`/v1/orders/${open.id}/submit`, {
          expectedRevision: more.json<OrderSnapshot>().revision,
        });
        expect(send.statusCode, send.body).toBe(422);
        expect(send.json<ErrorBody>().error.code).toBe('ITEM_UNAVAILABLE');
      } finally {
        await sell('garlic_bread', true);
      }
    });
  });

  describe('A1-08: the hub decides whether it is a first order', () => {
    const withCoupon = (extra: object) => ({
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [pizza], couponCodes: ['FIRST5'] },
      ...extra,
    });

    it('a request that only says "first order" gets no first-order coupon', async () => {
      const res = await post('/v1/orders', withCoupon({ isFirstOrder: true }));
      expect(res.statusCode, res.body).toBe(422);
      expect(JSON.stringify(res.json<ErrorBody>().error.details)).toContain('COUPON_NOT_ELIGIBLE');
    });

    it('a new customer`s first-order coupon taken at create still holds at Send', async () => {
      const customer = await seedCustomer(db, location, staff, { name: 'Brand new' });
      const created = ok(await post('/v1/orders', withCoupon({ customer })));
      expect(created.quote.ok && created.quote.discountCents).toBe(500);
      const sent = await submit(created);
      expect(sent.quote.ok && sent.quote.discountCents).toBe(500);
      // A note later re-prices it as the same first order.
      const noted = ok(
        await revise(sent, [
          { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'ring the bell' } },
        ]),
      );
      expect(noted.quote.ok && noted.quote.discountCents).toBe(500);

      // Their next order is not a first order, whatever the request says.
      const second = await post(
        '/v1/orders',
        withCoupon({
          customer: { customerId: customer.customerId, customerVersion: customer.customerVersion },
          isFirstOrder: true,
        }),
      );
      expect(second.statusCode, second.body).toBe(422);
    });
  });
});
