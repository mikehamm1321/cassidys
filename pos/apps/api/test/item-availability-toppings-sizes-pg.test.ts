import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SetModifierAvailabilityResponseSchema,
  SetSizeAvailabilityResponseSchema,
  type CartLine,
  type OrderSnapshot,
} from '@cassidys/contracts';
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
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

const base = testDatabaseBaseUrl();
if (base === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping topping and size availability tests');
}

/**
 * Q-80 (owner, 2026-11-22): one-tap sold out for toppings and sizes, "but make sure only the
 * manager can do it". A cashier's terminal gets the manager-PIN sheet; the order service
 * reads the size flag from the latest menu as it does items and toppings (A1-04, R-18).
 */
describe.skipIf(base === undefined)('topping and size sold out (Q-80)', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  // Sunday 22 November 2026, 12:00 PM in the shop (PST). The menu has no hours: always open.
  const clock = fakeClock('2026-11-22T20:00:00Z');
  const location = systemIdGen.next();
  type Who = 'manager' | 'cashier' | 'owner';
  const post = (url: string, payload: object, who: Who = 'manager') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': systemIdGen.next() },
      payload,
    });
  const ok = (res: { statusCode: number; body: string; json: () => unknown }): unknown => {
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  const size = (sizeKey: string, available: boolean, who: Who = 'manager') =>
    post(`/v1/menu/sizes/${sizeKey}/availability`, { available }, who);
  const topping = (modifierId: string, available: boolean, who: Who = 'manager') =>
    post(`/v1/menu/modifiers/${modifierId}/availability`, { available }, who);
  const audits = (action: string) =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('location_id', '=', location)
      .where('action', '=', action)
      .orderBy('occurred_at')
      .execute();

  const pizza = (itemId = 'pizza_cheese', lineId = 'pz', variantId = 'large'): CartLine => ({
    lineId,
    itemId,
    variantId,
    quantity: 1,
    modifiers: [],
  });
  const draft = async (lines: CartLine[]): Promise<OrderSnapshot> =>
    ok(
      await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines, couponCodes: [] },
      }),
    ) as OrderSnapshot;
  const submit = (o: OrderSnapshot) =>
    post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
  const revise = (o: OrderSnapshot, events: object[]) =>
    post(`/v1/orders/${o.id}/revise`, { expectedRevision: o.revision, events });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_avail_q80'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'avail_q80',
        name: 'Availability Q-80',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ orderRules: { requireCustomer: false } }),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'avail_q80' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(async () => {
    staff = await refreshLogins(app, staff);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  describe('only a manager', () => {
    it("a cashier is refused, and a manager's PIN on the cashier's screen approves that one change", async () => {
      const refused = await size('large', false, 'cashier');
      expect(refused.statusCode).toBe(403);
      const error = refused.json<ErrorBody>().error;
      expect(error).toMatchObject({
        code: 'PERMISSION_DENIED',
        details: { permission: 'MENU_PUBLISH', overridable: true },
      });
      const challenge = error.details?.['challenge'];
      expect(typeof challenge).toBe('string');

      // A cashier's own PIN cannot approve it.
      const own = await post(
        '/v1/auth/override',
        { pin: PINS.cashier, permission: 'MENU_PUBLISH', reason: 'Large sold out', challenge },
        'cashier',
      );
      expect(own.statusCode).toBe(403);

      const approval = ok(
        await post(
          '/v1/auth/override',
          { pin: PINS.manager, permission: 'MENU_PUBLISH', reason: 'Large sold out', challenge },
          'cashier',
        ),
      ) as { overrideId: string };
      // Good only for the change it was asked for: not to bring Large back.
      const other = await post(
        '/v1/menu/sizes/large/availability',
        { available: true, overrideId: approval.overrideId },
        'cashier',
      );
      expect(other.statusCode).toBe(403);
      expect(other.json<ErrorBody>().error.code).toBe('APPROVAL_SPENT');

      const done = SetSizeAvailabilityResponseSchema.parse(
        ok(
          await post(
            '/v1/menu/sizes/large/availability',
            { available: false, overrideId: approval.overrideId },
            'cashier',
          ),
        ),
      );
      expect(done).toMatchObject({ sizeKey: 'large', available: false, changed: true });
      const [row] = await audits('MENU_SIZE_AVAILABILITY');
      expect(row).toMatchObject({
        actor_employee_id: staff.cashier.employeeId,
        details: { approvedBy: staff.manager.employeeId, from: true, to: false },
      });
      // Spent: the same approval does nothing a second time.
      const again = await post(
        '/v1/menu/sizes/large/availability',
        { available: false, overrideId: approval.overrideId },
        'cashier',
      );
      expect(again.statusCode).toBe(403);
      ok(await size('large', true));
    });

    it('a cashier cannot sell out a topping or an item without a manager either', async () => {
      for (const res of [
        await topping('mushroom', false, 'cashier'),
        await post('/v1/menu/items/pizza_cheese/availability', { available: false }, 'cashier'),
      ]) {
        expect(res.statusCode).toBe(403);
        expect(res.json<ErrorBody>().error.details).toMatchObject({ overridable: true });
      }
    });

    it('answers 404 for a topping or size the menu does not have', async () => {
      const t = await topping('no_such_topping', false);
      expect(t.statusCode).toBe(404);
      expect(t.json<ErrorBody>().error.code).toBe('MODIFIER_NOT_FOUND');
      const s = await size('jumbo', false);
      expect(s.statusCode).toBe(404);
      expect(s.json<ErrorBody>().error.code).toBe('SIZE_NOT_FOUND');
      const bad = await post('/v1/menu/sizes/large/availability', { available: false, why: 1 });
      expect(bad.statusCode).toBe(400);
    });

    it('answers 422 for a size no pizza comes in: the POS could never bring it back', async () => {
      const r = await size('regular', false);
      expect(r.statusCode, r.body).toBe(422);
      expect(r.json<ErrorBody>().error.code).toBe('SIZE_NOT_PIZZA');
    });
  });

  describe('a sold-out topping', () => {
    it('reaches the terminals and refuses new food asking for it', async () => {
      const out = SetModifierAvailabilityResponseSchema.parse(ok(await topping('mushroom', false)));
      try {
        const menu = await app.inject({
          method: 'GET',
          url: '/v1/menu',
          headers: staff.cashier.headers,
        });
        const served = menu.json<{
          menuVersionId: string;
          document: { modifiers: { id: string; available: boolean }[] };
        }>();
        expect(served.menuVersionId).toBe(out.menuVersionId);
        expect(served.document.modifiers.find((m) => m.id === 'mushroom')?.available).toBe(false);
        const fresh = await post('/v1/orders', {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [{ ...pizza(), modifiers: [{ modifierId: 'mushroom' }] }],
            couponCodes: [],
          },
        });
        expect(fresh.statusCode).toBe(422);
        expect(JSON.stringify(fresh.json<ErrorBody>().error.details)).toContain(
          'MODIFIER_UNAVAILABLE',
        );
        // A specialty with it in the recipe is sold without it, and says so.
        const veggie = await draft([pizza('pizza_veggie_delight')]);
        expect(veggie.quote.ok).toBe(true);
        if (veggie.quote.ok) expect(veggie.quote.warnings.join(' ')).toMatch(/No Mushroom today/);
      } finally {
        ok(await topping('mushroom', true));
      }
    });

    it('a recipe topping 86`d since the order started is named at Send; taken off, it sends', async () => {
      const open = await draft([pizza('pizza_veggie_delight')]);
      ok(await topping('mushroom', false));
      try {
        const refused = await submit(open);
        expect(refused.statusCode, refused.body).toBe(422);
        const error = refused.json<ErrorBody>().error;
        expect(error.code).toBe('ITEM_UNAVAILABLE');
        expect(error.message).toMatch(/Mushroom \(on the Veggie Delight\)/);
        const removed = ok(
          await revise(open, [
            {
              type: 'LineChanged',
              lineId: 'pz',
              line: {
                ...pizza('pizza_veggie_delight'),
                modifiers: [{ modifierId: 'mushroom', action: 'REMOVE' }],
              },
            },
          ]),
        ) as OrderSnapshot;
        const sent = await submit(removed);
        expect(sent.statusCode, sent.body).toBe(200);
      } finally {
        ok(await topping('mushroom', true));
      }
    });

    it('a sent pizza with it in the recipe is left as sold: a note does not change its ticket', async () => {
      const sent = ok(await submit(await draft([pizza('pizza_veggie_delight')]))) as OrderSnapshot;
      ok(await topping('mushroom', false));
      try {
        const noted = ok(
          await revise(sent, [
            { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'ring the bell' } },
          ]),
        ) as OrderSnapshot;
        expect(noted.quote.ok && noted.quote.lines[0]?.kitchen).toEqual(
          sent.quote.ok && sent.quote.lines[0]?.kitchen,
        );
        expect(noted.quote.ok && noted.quote.totalCents).toBe(
          sent.quote.ok && sent.quote.totalCents,
        );
      } finally {
        ok(await topping('mushroom', true));
      }
    });
  });

  describe('a sold-out size', () => {
    it('refuses new food in that size by name, leaving other sizes alone', async () => {
      ok(await size('large', false));
      try {
        const fresh = await post('/v1/orders', {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [pizza()], couponCodes: [] },
        });
        expect(fresh.statusCode).toBe(422);
        expect(JSON.stringify(fresh.json<ErrorBody>().error.details)).toContain(
          'VARIANT_UNAVAILABLE',
        );
        const medium = await draft([pizza('pizza_cheese', 'pz', 'medium')]);
        expect(medium.quote.ok).toBe(true);
      } finally {
        ok(await size('large', true));
      }
    });

    it('an order started before the size went out is refused at Send naming it (R-18)', async () => {
      const open = await draft([pizza()]);
      ok(await size('large', false));
      try {
        const refused = await submit(open);
        expect(refused.statusCode, refused.body).toBe(422);
        const error = refused.json<ErrorBody>().error;
        expect(error.code).toBe('ITEM_UNAVAILABLE');
        expect(error.message).toMatch(/Large Cheese Pizza/);
        expect(error.message).toMatch(/no longer available/);
      } finally {
        ok(await size('large', true));
      }
      expect((await submit(open)).statusCode).toBe(200);
    });

    it('on a sent order: the untouched Large stays priced; adding or changing a Large is refused', async () => {
      const sent = ok(await submit(await draft([pizza()]))) as OrderSnapshot;
      ok(await size('large', false));
      try {
        const noted = await revise(sent, [
          { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'extra napkins' } },
        ]);
        expect(noted.statusCode, noted.body).toBe(200);
        const now = noted.json<OrderSnapshot>();
        const added = await revise(now, [
          { type: 'LineAdded', line: pizza('pizza_cheese', 'pz2') },
        ]);
        expect(added.statusCode, added.body).toBe(422);
        expect(added.json<ErrorBody>().error.message).toMatch(/Large Cheese Pizza/);
        const changed = await revise(now, [
          { type: 'LineChanged', lineId: 'pz', line: { ...pizza(), quantity: 2 } },
        ]);
        expect(changed.statusCode, changed.body).toBe(422);
      } finally {
        ok(await size('large', true));
      }
    });
  });
});
