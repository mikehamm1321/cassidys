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
import { defaultCustomer } from './helpers/customer';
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
        customer: await defaultCustomer(db, locationId, staff),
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

    /** The POS flow: refused with a challenge, a manager approves that change by PIN. */
    const approve = async (refused: { statusCode: number; body: string }) => {
      expect(refused.statusCode).toBe(403);
      const challenge = errorOf(refused).details?.['challenge'];
      expect(challenge).toMatch(/^[0-9a-f]{64}$/);
      const res = await post('/v1/auth/override', {
        pin: PINS.manager,
        permission: 'DISCOUNT_OVER_LIMIT',
        reason: 'loyal customer',
        challenge,
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<ManagerOverrideResponse>().overrideId;
    };
    const fifty = { kind: 'PERCENT', bps: 5000 } as const;

    it('accepts a manager, or a one-time manager approval', async () => {
      expect((await discount(await draft(), fifty, 'manager')).statusCode).toBe(200);
      const order = await draft();
      const overrideId = await approve(await discount(order, fifty));
      const approved = await discount(order, fifty, 'cashier', overrideId);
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

    it('binds an approval to the order, the change and the session that asked (M6-T10d)', async () => {
      const order = await draft();
      const overrideId = await approve(await discount(order, fifty));
      const refusedAs = (res: { statusCode: number; body: string }) => [
        res.statusCode,
        errorOf(res).code,
      ];
      // A bigger discount than the manager approved.
      expect(
        refusedAs(await discount(order, { kind: 'PERCENT', bps: 10000 }, 'cashier', overrideId)),
      ).toEqual([403, 'APPROVAL_NOT_VALID']);
      // The same change on another order.
      expect(refusedAs(await discount(await draft(), fifty, 'cashier', overrideId))).toEqual([
        403,
        'APPROVAL_NOT_VALID',
      ]);
      // Another session (signed in again on this terminal) cannot spend it.
      const other = await refreshLogins(app, staff);
      const elsewhere = await app.inject({
        method: 'POST',
        url: `/v1/orders/${order.id}/revise`,
        headers: { ...other.cashier.headers, 'idempotency-key': key() },
        payload: {
          expectedRevision: order.revision,
          events: [
            {
              type: 'AdjustmentApplied',
              adjustment: { kind: 'MANUAL', discount: { ...fifty, reason: 'regular' } },
            },
          ],
          overrideId,
        },
      });
      expect(refusedAs(elsewhere)).toEqual([403, 'APPROVAL_NOT_VALID']);
      // None of those spent it: the approved change still goes through, once.
      const approved = await discount(order, fifty, 'cashier', overrideId);
      expect(approved.statusCode, approved.body).toBe(200);
      // Who approved it is on record with the order and revision it was used for.
      const used = await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('action', '=', 'MANAGER_OVERRIDE_USED')
        .where('target_id', '=', order.id)
        .executeTakeFirstOrThrow();
      expect(used.actor_employee_id).toBe(staff.manager.employeeId);
      expect(used.details).toMatchObject({
        overrideId,
        permission: 'DISCOUNT_OVER_LIMIT',
        revision: approved.json<OrderSnapshot>().revision,
      });
    });

    it('refuses an approval for another permission, an expired one, or one for an older revision (M6-T10d)', async () => {
      const refusedAs = (res: { statusCode: number; body: string }) => [
        res.statusCode,
        errorOf(res).code,
      ];
      // A manager approves "cancel" but names the discount's change: not a discount approval.
      const order = await draft();
      const challenge = errorOf(await discount(order, fifty)).details?.['challenge'];
      const cancelApproval = await post('/v1/auth/override', {
        pin: PINS.manager,
        permission: 'ORDER_CANCEL',
        reason: 'wrong permission',
        challenge,
      });
      expect(cancelApproval.statusCode).toBe(201);
      const wrong = cancelApproval.json<ManagerOverrideResponse>().overrideId;
      expect(refusedAs(await discount(order, fifty, 'cashier', wrong))).toEqual([
        403,
        'APPROVAL_NOT_VALID',
      ]);

      // Approved, then the order moved on: the same change at the new revision is new.
      const overrideId = await approve(await discount(order, fifty));
      const noted = await post(
        `/v1/orders/${order.id}/revise`,
        {
          expectedRevision: order.revision,
          events: [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'call me' } }],
        },
        'manager',
      );
      expect(noted.statusCode, noted.body).toBe(200);
      const moved = noted.json<OrderSnapshot>();
      expect(refusedAs(await discount(moved, fifty, 'cashier', overrideId))).toEqual([
        403,
        'APPROVAL_NOT_VALID',
      ]);

      // Expired: approvals last OVERRIDE_TTL_SECONDS (90 by default).
      const late = await approve(await discount(moved, fifty));
      clock.advanceSeconds(91);
      expect(refusedAs(await discount(moved, fifty, 'cashier', late))).toEqual([
        403,
        'APPROVAL_NOT_VALID',
      ]);
    });

    it('never lets a permission the cashier holds drop the approval another needs (M6-T10d)', async () => {
      // A role that may give big discounts but not void sent lines (roles are data).
      const cashierRole = await db
        .selectFrom('roles')
        .select('permissions')
        .where('id', '=', 'CASHIER')
        .executeTakeFirstOrThrow();
      await db
        .updateTable('roles')
        .set({
          permissions: JSON.stringify([...cashierRole.permissions, 'DISCOUNT_OVER_LIMIT']),
        })
        .where('id', '=', 'CASHIER')
        .execute();
      try {
        const o = await draft();
        const submitted = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
        const sent = await post(`/v1/orders/${o.id}/fulfillment`, {
          expectedRevision: submitted.json<OrderSnapshot>().revision,
          action: 'FIRE',
        });
        expect(sent.statusCode, sent.body).toBe(200);
        const mixed = (overrideId?: string) =>
          post(`/v1/orders/${o.id}/revise`, {
            expectedRevision: sent.json<OrderSnapshot>().revision,
            events: [
              { type: 'LineVoided', lineId: 'a', reason: 'wrong pizza' },
              {
                type: 'AdjustmentApplied',
                adjustment: { kind: 'MANUAL', discount: { ...fifty, reason: 'sorry' } },
              },
            ],
            ...(overrideId === undefined ? {} : { overrideId }),
          });
        const refused = await mixed();
        expect([refused.statusCode, errorOf(refused).code]).toEqual([403, 'PERMISSION_DENIED']);
        expect(errorOf(refused).details).toMatchObject({ permission: 'ORDER_VOID_SENT' });
        // A made-up approval id is not an approval.
        const forged = await mixed('00000000-0000-4000-8000-000000000000');
        expect([forged.statusCode, errorOf(forged).code]).toEqual([403, 'APPROVAL_NOT_VALID']);
      } finally {
        await db
          .updateTable('roles')
          .set({ permissions: JSON.stringify(cashierRole.permissions) })
          .where('id', '=', 'CASHIER')
          .execute();
      }
    });

    it('keeps an approval when the approved write fails (M6-T10d)', async () => {
      const order = await draft();
      const change = (overrideId?: string) =>
        post(`/v1/orders/${order.id}/revise`, {
          expectedRevision: order.revision,
          events: [
            {
              type: 'AdjustmentApplied',
              adjustment: { kind: 'MANUAL', discount: { ...fifty, reason: 'regular' } },
            },
            { type: 'LineAdded', line: { ...line, lineId: 'b', itemId: 'not_on_menu' } },
          ],
          ...(overrideId === undefined ? {} : { overrideId }),
        });
      const overrideId = await approve(await change());
      const failed = await change(overrideId);
      expect([failed.statusCode, errorOf(failed).code]).toEqual([422, 'ORDER_NOT_PRICEABLE']);
      const row = await db
        .selectFrom('manager_overrides')
        .select('consumed_at')
        .where('id', '=', overrideId)
        .executeTakeFirstOrThrow();
      expect(row.consumed_at).toBeNull();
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
