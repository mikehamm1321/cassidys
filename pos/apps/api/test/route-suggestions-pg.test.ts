import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { DispatchBoardSchema, RouteSuggestionsResponseSchema } from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  StaffStore,
  MenuStore,
  OrderStore,
  DispatchQueries,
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
import { shopFromZones } from '../src/routes/route-suggestions';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * M5-T13 GET /v1/dispatch/route-suggestions. Positions are on a km grid around a shop at
 * 0,0 (near the equator one km of latitude or longitude is the same):
 *   #21 (1 N, 0)  #22 (1 N, 0.4 E)  #23 (1 S, 0)  #24 no known position.
 * Worked by hand: #21 and #22 are 0.4 km apart in the same direction and go together, #21
 * first (nearer). #23 is the opposite way (2.0 km from #21, but 2.0^2 > 1^2 + 1^2), so alone.
 * #24 is never grouped. No promises and the same placed time, so order numbers set the order.
 */
const base = testDatabaseBaseUrl();
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const grid = (north: number, east: number) => ({
  latitude: north / KM_PER_DEGREE,
  longitude: east / KM_PER_DEGREE,
});
describe.skipIf(!base)('route suggestions (read-only, dispatch board rights)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, orders: OrderStore, menuId: string;
  let driverHeaders: Record<string, string>;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    driver = systemIdGen.next();
  const seeded: Record<number, OrderSnapshot> = {};
  const get = (headers: Record<string, string> = staff.manager.headers) =>
    app.inject({ method: 'GET', url: '/v1/dispatch/route-suggestions', headers });
  const setSettings = (value: unknown) =>
    db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ routeSuggestions: value }) })
      .where('id', '=', location)
      .execute();
  const actor = () => ({ deviceId: staff.deviceId, employeeId: staff.owner.employeeId });
  async function seedOrder(n: number, position: { latitude: number; longitude: number } | null) {
    const at = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: n,
      businessDate: '2026-11-08',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: at,
      submittedAt: at,
      createdBy: actor(),
      createdAt: at,
      updatedAt: at,
      // Contact details are covered by the dispatch board tests; positions are what matter here.
      customer: null,
      delivery: {
        menuVersionId: menuId,
        checkedAt: at,
        eligibility: { status: 'OUTSIDE' },
        notices: [],
        location: position
          ? {
              status: 'MATCH',
              coordinates: position,
              precision: 'ROOFTOP',
              provider: 'synthetic',
              lookedUpAt: at,
              freshUntil: '2027-11-08T20:00:00.000Z',
              source: 'CACHE',
              stale: false,
            }
          : { status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' },
      },
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 0,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 0,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await orders.create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor: actor(),
      occurredAt: clock.now(),
    });
    seeded[n] = snapshot;
  }
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_route_suggest'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'route_suggest_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'route_suggest_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    await new StaffStore(db).createEmployee({
      id: driver,
      locationId: location,
      displayName: 'Synthetic driver',
      roleId: 'DRIVER',
      pinHash: await hashPin('4567'),
      now: clock.now(),
    });
    driverHeaders = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '4567', driver)).token,
      staff.deviceToken,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    // Seeded out of number order on purpose.
    await seedOrder(23, grid(-1, 0));
    await seedOrder(22, grid(1, 0.4));
    await seedOrder(24, null);
    await seedOrder(21, grid(1, 0));
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs the same rights as the dispatch board', async () => {
    expect((await get({})).statusCode).toBe(401);
    expect((await get(driverHeaders)).statusCode).toBe(403);
    expect((await get(staff.cashier.headers)).statusCode).toBe(403);
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    for (const removed of ['CUSTOMER_VIEW', 'DELIVERY_RUN_MANAGE']) {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== removed)) })
        .where('id', '=', 'MANAGER')
        .execute();
      try {
        const denied = await get();
        expect(denied.statusCode).toBe(403);
        expect(denied.body).not.toContain('suggestions');
      } finally {
        await db
          .updateTable('roles')
          .set({ permissions: JSON.stringify(role.permissions) })
          .where('id', '=', 'MANAGER')
          .execute();
      }
    }
  });

  it('shows nothing until the shop position is set, and nothing when turned off', async () => {
    await setSettings({});
    expect((await get()).json()).toEqual({ status: 'NOT_CONFIGURED' });
    await setSettings({ enabled: false, shop: grid(0, 0) });
    expect((await get()).json()).toEqual({ status: 'OFF' });
    // An unreadable setting hides the strip rather than guessing.
    await setSettings({ maxStops: 5, shop: grid(0, 0) });
    expect((await get()).json()).toEqual({ status: 'NOT_CONFIGURED' });
  });

  it('takes the shop from the first delivery circle when nobody entered it', () => {
    const zone = (shape: unknown) =>
      ({ id: 'z', name: 'Zone', feeCents: 0, minimumSubtotalCents: 0, shape }) as never;
    const centre = { latitude: 45.5, longitude: -122.6 };
    expect(shopFromZones(undefined)).toBeUndefined();
    expect(
      shopFromZones([zone({ kind: 'ZIP_CODES', zips: ['97201'], country: 'US' })]),
    ).toBeUndefined();
    expect(shopFromZones([zone({ kind: 'RADIUS_MILES', miles: 3 })])).toBeUndefined();
    expect(
      shopFromZones([
        zone({ kind: 'RADIUS_MILES', miles: 3 }),
        zone({ kind: 'RADIUS_MILES', miles: 5, center: centre }),
      ]),
    ).toEqual(centre);
  });

  it('suggests runs from the current board and stores and assigns nothing', async () => {
    await setSettings({ shop: grid(0, 0) });
    const counts = async () => ({
      runs: (
        await db.selectFrom('delivery_runs').select(db.fn.countAll().as('n')).executeTakeFirst()
      )?.n,
      stops: (
        await db
          .selectFrom('delivery_run_stops')
          .select(db.fn.countAll().as('n'))
          .executeTakeFirst()
      )?.n,
      audit: (await db.selectFrom('audit_logs').select(db.fn.countAll().as('n')).executeTakeFirst())
        ?.n,
      revisions: (
        await db.selectFrom('order_revisions').select(db.fn.countAll().as('n')).executeTakeFirst()
      )?.n,
    });
    const before = await counts();
    const response = await get();
    expect(response.statusCode, response.body).toBe(200);
    const body = RouteSuggestionsResponseSchema.parse(response.json());
    expect(await counts()).toEqual(before);
    const id = (n: number) => seeded[n]?.id;
    expect(body).toEqual({
      status: 'OK',
      asOf: '2026-11-08T20:00:00.000Z',
      truncated: false,
      suggestions: [
        {
          kind: 'RUN',
          stops: [
            { orderId: id(21), revision: 1, displayNumber: 21 },
            { orderId: id(22), revision: 1, displayNumber: 22 },
          ],
          spreadMeters: 400,
          waitMinutes: 0,
          reason: 'same direction, 0.2 miles apart',
        },
        {
          kind: 'ALONE',
          stops: [{ orderId: id(23), revision: 1, displayNumber: 23 }],
          spreadMeters: 0,
          waitMinutes: 0,
          reason: 'nothing else close in the same direction',
        },
        {
          kind: 'NO_POSITION',
          stops: [{ orderId: id(24), revision: 1, displayNumber: 24 }],
          spreadMeters: 0,
          waitMinutes: 0,
          reason: 'address not located, send alone',
        },
      ],
    });
    // Only order ids and numbers leave; no coordinates or lookup details.
    expect(response.body).not.toContain('synthetic');
    expect(response.body).not.toContain('latitude');
    // The revisions are the board's own, so accepting a suggestion matches its checks.
    const board = DispatchBoardSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/dispatch/board',
          headers: staff.manager.headers,
        })
      ).json(),
    );
    for (const s of body.status === 'OK' ? body.suggestions : [])
      for (const stop of s.stops)
        expect(board.readyOrders.find((o) => o.id === stop.orderId)?.revision).toBe(stop.revision);
  });

  it('honours the stored limits', async () => {
    // A 300 m limit splits #21 and #22 (0.4 km apart).
    await setSettings({ shop: grid(0, 0), maxSpreadMeters: 300 });
    const body = RouteSuggestionsResponseSchema.parse((await get()).json());
    expect(body.status === 'OK' && body.suggestions.map((s) => s.kind)).toEqual([
      'ALONE',
      'ALONE',
      'ALONE',
      'NO_POSITION',
    ]);
  });

  it('answers a plain retryable 503 without details when the board cannot be read', async () => {
    await setSettings({ shop: grid(0, 0) });
    const spy = vi
      .spyOn(DispatchQueries.prototype, 'board')
      .mockRejectedValueOnce(new Error('SQL detail with 1 Synthetic Street'));
    try {
      const response = await get();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'ROUTE_SUGGESTIONS_UNAVAILABLE', retryable: true },
      });
      expect(response.body).not.toContain('Synthetic');
    } finally {
      spy.mockRestore();
    }
  });
});
