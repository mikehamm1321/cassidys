import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ManagerOverrideResponse, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();

/**
 * Owner, 2026-11-14 (Q-73): one discount per order, a $ off coupon comes off one pizza once,
 * and ">10% needs manager": the 15% and 20% coupons ask for DISCOUNT_OVER_LIMIT like a manual
 * percent over the limit; 10% and the $ off coupons do not.
 */
describe.skipIf(baseUrl === undefined)("Cassidy's coupons at the hub (wave 20)", () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const clock = fakeClock('2026-11-08T03:00:00.000Z');
  const locationId = systemIdGen.next();
  let n = 0;
  const key = () => `coupon-${String(++n)}`;

  const post = (url: string, payload: object, who: 'owner' | 'manager' | 'cashier' = 'cashier') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': key() },
      payload,
    });
  const xl = (lineId: string) => ({
    lineId,
    itemId: 'pizza_cheese',
    variantId: 'xlarge',
    quantity: 1,
    modifiers: [],
  });
  const large = {
    lineId: 'lg',
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
  };
  const draft = async (lines: object[] = [large]): Promise<OrderSnapshot> => {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, locationId, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<OrderSnapshot>();
  };
  type Edit =
    | { type: 'AdjustmentApplied'; adjustment: { kind: 'COUPON'; code: string } }
    | { type: 'AdjustmentRemoved'; adjustment: { kind: 'COUPON'; code: string } }
    | {
        type: 'AdjustmentApplied';
        adjustment: { kind: 'MANUAL'; discount: { kind: 'PERCENT'; bps: number; reason: string } };
      };
  const apply = (code: string): Edit => ({
    type: 'AdjustmentApplied',
    adjustment: { kind: 'COUPON', code },
  });
  const remove = (code: string): Edit => ({
    type: 'AdjustmentRemoved',
    adjustment: { kind: 'COUPON', code },
  });
  const revise = (
    o: OrderSnapshot,
    events: Edit[],
    who: 'manager' | 'cashier' = 'cashier',
    overrideId?: string,
  ) =>
    post(
      `/v1/orders/${o.id}/revise`,
      {
        expectedRevision: o.revision,
        events,
        ...(overrideId === undefined ? {} : { overrideId }),
      },
      who,
    );
  const errorOf = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string; details?: Record<string, unknown> } }).error;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_coupons'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'coupons_api',
        name: 'Coupons API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(locationId, cassidysMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'coupons_api',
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

  it('lets a cashier give 10% and the $ off coupons without a manager', async () => {
    for (const code of ['OTHER10', 'LG2OFF']) {
      const res = await revise(await draft(), [apply(code)]);
      expect(res.statusCode, res.body).toBe(200);
      const quote = res.json<OrderSnapshot>().quote;
      expect(quote.ok).toBe(true);
      if (quote.ok) expect(quote.adjustments.map((a) => a.code)).toEqual([code]);
    }
  });

  it('asks a manager for 15% and 20%, and takes a manager or a one-time approval', async () => {
    for (const code of ['SCHOOL15', 'BUSINESS15', 'EMPLOYEE20']) {
      const res = await revise(await draft(), [apply(code)]);
      expect(res.statusCode).toBe(403);
      expect(errorOf(res)).toMatchObject({
        code: 'PERMISSION_DENIED',
        details: { permission: 'DISCOUNT_OVER_LIMIT', overridable: true },
      });
    }
    expect((await revise(await draft(), [apply('EMPLOYEE20')], 'manager')).statusCode).toBe(200);
    const order = await draft();
    const refused = await revise(order, [apply('SCHOOL15')]);
    const challenge = errorOf(refused).details?.['challenge'];
    const approval = await post('/v1/auth/override', {
      pin: PINS.manager,
      permission: 'DISCOUNT_OVER_LIMIT',
      reason: 'school order',
      challenge,
    });
    expect(approval.statusCode, approval.body).toBe(201);
    const { overrideId } = approval.json<ManagerOverrideResponse>();
    const approved = await revise(order, [apply('SCHOOL15')], 'cashier', overrideId);
    expect(approved.statusCode, approved.body).toBe(200);
    const quote = approved.json<OrderSnapshot>().quote;
    expect(quote.ok && quote.adjustments[0]?.requiresManager).toBe(true);
  });

  it('an approval for SCHOOL15 is good for that change only: not EMPLOYEE20, not a later revision', async () => {
    const refusedAs = (res: { statusCode: number; body: string }) => [
      res.statusCode,
      errorOf(res).code,
    ];
    const approveSchool = async (o: OrderSnapshot) => {
      const challenge = errorOf(await revise(o, [apply('SCHOOL15')])).details?.['challenge'];
      const res = await post('/v1/auth/override', {
        pin: PINS.manager,
        permission: 'DISCOUNT_OVER_LIMIT',
        reason: 'school order',
        challenge,
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<ManagerOverrideResponse>().overrideId;
    };
    const order = await draft();
    const forSchool = await approveSchool(order);
    expect(refusedAs(await revise(order, [apply('EMPLOYEE20')], 'cashier', forSchool))).toEqual([
      403,
      'APPROVAL_NOT_VALID',
    ]);
    // The order moved on (a 10% put on and taken off): the approval was for the old revision.
    const moved = (await revise(order, [apply('OTHER10')])).json<OrderSnapshot>();
    const back = (await revise(moved, [remove('OTHER10')])).json<OrderSnapshot>();
    expect(refusedAs(await revise(back, [apply('SCHOOL15')], 'cashier', forSchool))).toEqual([
      403,
      'APPROVAL_NOT_VALID',
    ]);
    // A fresh approval for the order as it is now goes through.
    const fresh = await approveSchool(back);
    const ok = await revise(back, [apply('SCHOOL15')], 'cashier', fresh);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('replacing one discount with another asks only for what is put on', async () => {
    const withTen = (await revise(await draft(), [apply('OTHER10')])).json<OrderSnapshot>();
    const up = await revise(withTen, [remove('OTHER10'), apply('EMPLOYEE20')]);
    expect(up.statusCode).toBe(403);
    const byManager = await revise(withTen, [remove('OTHER10'), apply('EMPLOYEE20')], 'manager');
    expect(byManager.statusCode, byManager.body).toBe(200);
    const big = byManager.json<OrderSnapshot>();
    // Taking a big one off, or swapping it for 10%, needs nobody.
    const down = await revise(big, [remove('EMPLOYEE20'), apply('OTHER10')]);
    expect(down.statusCode, down.body).toBe(200);
    expect(down.json<OrderSnapshot>().cart.couponCodes).toEqual(['OTHER10']);
  });

  it('applies the same rule when a coupon comes with a new order', async () => {
    const create = (code: string, who: 'manager' | 'cashier') =>
      post(
        '/v1/orders',
        {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [large], couponCodes: [code] },
        },
        who,
      );
    expect((await create('OTHER10', 'cashier')).statusCode).toBe(201);
    const refused = await create('EMPLOYEE20', 'cashier');
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused).details).toMatchObject({ permission: 'DISCOUNT_OVER_LIMIT' });
    expect((await create('EMPLOYEE20', 'manager')).statusCode).toBe(201);
  });

  it('prices $3 off once for two XL pizzas, and refuses a staff discount beside a coupon', async () => {
    const res = await revise(await draft([xl('a'), xl('b')]), [apply('XL3OFF')]);
    expect(res.statusCode, res.body).toBe(200);
    const priced = res.json<OrderSnapshot>();
    expect(priced.quote.ok && priced.quote.discountCents).toBe(300);
    const both = await revise(priced, [
      {
        type: 'AdjustmentApplied',
        adjustment: { kind: 'MANUAL', discount: { kind: 'PERCENT', bps: 500, reason: 'regular' } },
      },
    ]);
    // The hub refuses the change: the order keeps its one discount.
    expect(both.statusCode).toBe(422);
    expect(errorOf(both)).toMatchObject({
      code: 'ORDER_NOT_PRICEABLE',
      details: { errors: [{ code: 'COUPON_STACKING', path: 'manualDiscount' }] },
    });
  });
});
