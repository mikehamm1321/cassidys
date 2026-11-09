import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ManagerOverrideResponse, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();

describe.skipIf(baseUrl === undefined)(
  'manual discounts need a manager above the limit (M6-T10c)',
  () => {
    let db: Db;
    let app: FastifyInstance;
    let staff: StaffFixture;
    // Saturday evening, store open; the placeholder menu's limit is 10% or $5 (Q-07 default).
    const clock = fakeClock('2026-11-08T05:30:00.000Z');
    const locationId = systemIdGen.next();
    let n = 0;
    const key = () => `disc-${String(++n)}`;

    const post = (url: string, payload: object, who: 'owner' | 'manager' | 'cashier' = 'cashier') =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...staff[who].headers, 'idempotency-key': key() },
        payload,
      });
    const line = {
      lineId: 'a',
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    };
    const draft = async (): Promise<OrderSnapshot> => {
      const res = await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [line], couponCodes: [] },
      });
      expect(res.statusCode).toBe(201);
      return res.json<OrderSnapshot>();
    };
    const discount = (
      o: OrderSnapshot,
      d: { kind: 'PERCENT'; bps: number } | { kind: 'AMOUNT'; cents: number },
      who: 'manager' | 'cashier' = 'cashier',
      overrideId?: string,
    ) =>
      post(
        `/v1/orders/${o.id}/revise`,
        {
          expectedRevision: o.revision,
          events: [
            {
              type: 'AdjustmentApplied',
              adjustment: { kind: 'MANUAL', discount: { ...d, reason: 'regular' } },
            },
          ],
          ...(overrideId === undefined ? {} : { overrideId }),
        },
        who,
      );
    const errorOf = (res: { body: string }) =>
      (JSON.parse(res.body) as { error: { code: string; details?: Record<string, unknown> } })
        .error;

    beforeAll(async () => {
      db = createDb({
        connectionString: await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_discounts'),
      });
      await resetAndMigrate(db);
      await db
        .insertInto('locations')
        .values({
          id: locationId,
          slug: 'discounts_api',
          name: 'Discounts API',
          timezone: 'America/Los_Angeles',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: JSON.stringify({}),
        })
        .execute();
      const menus = new MenuStore(db, systemClock, systemIdGen);
      await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
      await menus.publish(locationId);
      app = buildApp({
        config: loadConfig({
          NODE_ENV: 'test',
          LOCATION_ID: 'discounts_api',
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

    it('lets a cashier give up to the limit, and asks for a manager above it', async () => {
      expect((await discount(await draft(), { kind: 'PERCENT', bps: 1000 })).statusCode).toBe(200);
      expect((await discount(await draft(), { kind: 'AMOUNT', cents: 500 })).statusCode).toBe(200);
      for (const d of [
        { kind: 'PERCENT', bps: 1001 },
        { kind: 'AMOUNT', cents: 501 },
      ] as const) {
        const res = await discount(await draft(), d);
        expect(res.statusCode).toBe(403);
        expect(errorOf(res)).toMatchObject({
          code: 'PERMISSION_DENIED',
          details: { permission: 'DISCOUNT_OVER_LIMIT', overridable: true },
        });
      }
    });

    it('accepts a manager, or a one-time manager approval', async () => {
      expect(
        (await discount(await draft(), { kind: 'PERCENT', bps: 5000 }, 'manager')).statusCode,
      ).toBe(200);
      const approval = await post('/v1/auth/override', {
        pin: PINS.manager,
        permission: 'DISCOUNT_OVER_LIMIT',
        reason: 'loyal customer',
      });
      expect(approval.statusCode).toBe(201);
      const { overrideId } = approval.json<ManagerOverrideResponse>();
      const approved = await discount(
        await draft(),
        { kind: 'PERCENT', bps: 5000 },
        'cashier',
        overrideId,
      );
      expect(approved.statusCode, approved.body).toBe(200);
      // The same approval cannot be spent twice.
      const again = await discount(
        await draft(),
        { kind: 'PERCENT', bps: 5000 },
        'cashier',
        overrideId,
      );
      expect(again.statusCode).toBe(403);
    });

    it('applies the same rule when a discount comes with a new order', async () => {
      const create = (bps: number) =>
        post('/v1/orders', {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [line],
            couponCodes: [],
            manualDiscount: { kind: 'PERCENT', bps, reason: 'regular' },
          },
        });
      expect((await create(1000)).statusCode).toBe(201);
      const big = await create(5000);
      expect(big.statusCode).toBe(403);
      expect(errorOf(big).details).toMatchObject({ permission: 'DISCOUNT_OVER_LIMIT' });
      // Amount discounts too, and a manager may create one.
      const amount = await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [line],
          couponCodes: [],
          manualDiscount: { kind: 'AMOUNT', cents: 600, reason: 'regular' },
        },
      });
      expect(amount.statusCode).toBe(403);
      const byManager = await post(
        '/v1/orders',
        {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [line],
            couponCodes: [],
            manualDiscount: { kind: 'PERCENT', bps: 5000, reason: 'regular' },
          },
        },
        'manager',
      );
      expect(byManager.statusCode).toBe(201);
    });

    it('checks every discount in one change and only takes a discount approval', async () => {
      const o = await draft();
      const both = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: { kind: 'MANUAL', discount: { kind: 'PERCENT', bps: 500, reason: 'a' } },
          },
          {
            type: 'AdjustmentApplied',
            adjustment: { kind: 'MANUAL', discount: { kind: 'PERCENT', bps: 5000, reason: 'b' } },
          },
        ],
      });
      expect(both.statusCode).toBe(403);
      // An approval for something else does not cover a discount.
      const cancelApproval = await post('/v1/auth/override', {
        pin: PINS.manager,
        permission: 'ORDER_CANCEL',
        reason: 'wrong approval',
      });
      const { overrideId } = cancelApproval.json<ManagerOverrideResponse>();
      const wrong = await discount(
        await draft(),
        { kind: 'PERCENT', bps: 5000 },
        'cashier',
        overrideId,
      );
      expect(wrong.statusCode).toBe(403);
    });

    it('refuses a sent-line void and a big discount in one change instead of burning an approval', async () => {
      const o = await draft();
      const submitted = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
      expect(submitted.statusCode).toBe(200);
      // Fired to the kitchen: voiding a line now needs a manager.
      const sent = await post(`/v1/orders/${o.id}/fulfillment`, {
        expectedRevision: submitted.json<OrderSnapshot>().revision,
        action: 'FIRE',
      });
      expect(sent.statusCode, sent.body).toBe(200);
      const s = sent.json<OrderSnapshot>();
      const mixed = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: s.revision,
        events: [
          { type: 'LineVoided', lineId: 'a', reason: 'wrong pizza' },
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'PERCENT', bps: 5000, reason: 'sorry' },
            },
          },
        ],
      });
      expect(mixed.statusCode).toBe(422);
      expect(errorOf(mixed).code).toBe('APPROVAL_BATCH_INVALID');
    });
  },
);
