import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SetItemAvailabilityResponseSchema,
  type OrderSnapshot,
  type SetItemAvailabilityResponse,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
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
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping item availability route tests');
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe.skipIf(baseUrl === undefined)('POST /v1/menu/items/:itemId/availability (M8-T08b)', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  let menus: MenuStore;
  // 21:30 Pacific on Saturday 7 Nov, while the store is open.
  const clock = fakeClock('2026-11-08T05:30:00.000Z');
  const locationId = systemIdGen.next();
  let n = 0;
  const key = () => `avail-${++n}`;
  let pushed: string[] = [];
  const client: OrderingClient = {
    heartbeat: () => Promise.resolve({ menuVersionId: pushed.at(-1) ?? null }),
    pushMenu: (menu) => {
      pushed.push(menu.versionId);
      return Promise.resolve();
    },
    orders: () => Promise.resolve([]),
    claim: () => Promise.resolve('GONE'),
    result: () => Promise.resolve('OK'),
  };

  type Who = 'owner' | 'manager' | 'cashier';
  const tap = (
    itemId: string,
    payload: unknown,
    who: Who = 'manager',
    idem: string | null = key(),
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/menu/items/${itemId}/availability`,
      headers: { ...staff[who].headers, ...(idem === null ? {} : { 'idempotency-key': idem }) },
      payload: payload as object,
    });
  const ok = async (itemId: string, available: boolean, who: Who = 'manager') => {
    const res = await tap(itemId, { available }, who);
    expect(res.statusCode, res.body).toBe(200);
    return SetItemAvailabilityResponseSchema.parse(res.json());
  };
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.cashier.headers, 'idempotency-key': key() },
      payload,
    });
  const cheeseCart = {
    lines: [
      { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
    ],
    couponCodes: [],
  };
  const audits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('action', '=', 'MENU_ITEM_AVAILABILITY')
      .orderBy('occurred_at')
      .execute();

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_item_availability');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-api-avail-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'item_availability',
        name: 'Item Availability',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    menus = new MenuStore(db, clock, systemIdGen);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'item_availability',
        SESSION_IDLE_SECONDS: '3600',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  beforeEach(async () => {
    staff = await refreshLogins(app, staff);
    pushed = [];
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('answers 409 MENU_NOT_PUBLISHED before the shop has published a menu', async () => {
    const res = await tap('pizza_cheese', { available: false });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('MENU_NOT_PUBLISHED');
    // Then publish the placeholder menu for the rest of the suite.
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
  });

  it('is for owners and managers only (Q-64), needs an idempotency key and a strict body', async () => {
    const cashier = await tap('pizza_cheese', { available: false }, 'cashier');
    expect(cashier.statusCode).toBe(403);
    expect(cashier.json<ErrorBody>().error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'MENU_PUBLISH' },
    });
    const noKey = await tap('pizza_cheese', { available: false }, 'manager', null);
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json<ErrorBody>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    for (const body of [{}, { available: 'no' }, { available: false, reason: 'rush' }]) {
      const bad = await tap('pizza_cheese', body);
      expect(bad.statusCode, JSON.stringify(body)).toBe(400);
      expect(bad.json<ErrorBody>().error.code).toBe('VALIDATION_FAILED');
    }
    const badId = await tap('Not-An-Id', { available: false });
    expect(badId.statusCode).toBe(400);
    expect((await menus.listVersions(locationId)).length).toBe(1);
  });

  it('answers 404 ITEM_NOT_FOUND for an item that is not on the published menu', async () => {
    const res = await tap('no_such_item', { available: false });
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('ITEM_NOT_FOUND');
  });

  it('sells an item out and back, audited, and a retry with the same key changes nothing', async () => {
    const before = await menus.getLatestPublished(locationId);
    if (before === undefined) throw new Error('not published');
    const idem = key();
    const first = await tap('wings', { available: false }, 'owner', idem);
    expect(first.statusCode).toBe(200);
    const body = SetItemAvailabilityResponseSchema.parse(first.json());
    expect(body).toMatchObject({
      itemId: 'wings',
      available: false,
      version: before.version + 1,
      changed: true,
    });
    const replay = await tap('wings', { available: false }, 'owner', idem);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual(body);

    // A fresh tap on an item already sold out: nothing new.
    const again = await ok('wings', false);
    expect(again).toEqual({ ...body, changed: false });
    expect((await menus.listVersions(locationId)).length).toBe(before.version + 1);

    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_employee_id: staff.owner.employeeId,
      device_id: staff.deviceId,
      target_id: 'wings',
      details: { itemId: 'wings', from: true, to: false, menuVersionId: body.menuVersionId },
    });

    const back = await ok('wings', true);
    expect(back).toMatchObject({ available: true, version: body.version + 1, changed: true });
    expect(await audits()).toHaveLength(2);
  });

  // Rule 5: everything that follows a publish follows a tap.
  it('serves the new version to terminals and pushes it to the website on the next pass', async () => {
    if (app.onlineIntake === undefined) throw new Error('intake not configured');
    await app.onlineIntake.runOnce();
    const sent = pushed.at(-1);
    const result = await ok('salad_garden', false);
    expect(result.menuVersionId).not.toBe(sent);

    const menu = await app.inject({
      method: 'GET',
      url: '/v1/menu',
      headers: staff.cashier.headers,
    });
    expect(menu.statusCode).toBe(200);
    const served = menu.json<{
      menuVersionId: string;
      document: { items: { id: string; available: boolean }[] };
    }>();
    expect(served.menuVersionId).toBe(result.menuVersionId);
    expect(served.document.items.find((i) => i.id === 'salad_garden')?.available).toBe(false);

    await app.onlineIntake.runOnce();
    expect(pushed.at(-1)).toBe(result.menuVersionId);
    await ok('salad_garden', true);
  });

  // Rule 6: the R-03 rule holds for a tap exactly as for an editor 86.
  it('refuses new lines for an item sold out this way, and takes them again once it is back', async () => {
    const started = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, locationId, staff),
      fulfillment: { type: 'PICKUP' },
      cart: cheeseCart,
    });
    expect(started.statusCode).toBe(201);
    const order = started.json<OrderSnapshot>();

    const out: SetItemAvailabilityResponse = await ok('pizza_cheese', false);
    expect(out.changed).toBe(true);
    try {
      // A new order with it cannot be priced.
      const fresh = await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: cheeseCart,
      });
      expect(fresh.statusCode).toBe(422);
      expect(JSON.stringify(fresh.json<ErrorBody>().error.details)).toContain('ITEM_UNAVAILABLE');
      // An order started before the tap is refused at Send, by name.
      const refused = await post(`/v1/orders/${order.id}/submit`, {
        expectedRevision: order.revision,
      });
      expect(refused.statusCode).toBe(422);
      const error = refused.json<ErrorBody>().error;
      expect(error.code).toBe('ITEM_UNAVAILABLE');
      expect(error.message).toMatch(/no longer available/);
    } finally {
      await ok('pizza_cheese', true);
    }
    const sent = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: order.revision });
    expect(sent.statusCode, sent.body).toBe(200);
  });

  it('leaves unpublished draft edits out of the published menu', async () => {
    const draft = await menus.getDraft(locationId);
    if (draft === undefined) throw new Error('no draft');
    const edited = { ...draft.document, name: 'Half-finished edit' };
    await menus.saveDraft(locationId, edited, {
      expectedRevision: draft.revision,
      updatedBy: null,
    });
    const result = await ok('salad_caesar', false);
    const latest = await menus.getPublishedById(result.menuVersionId);
    expect(latest?.document.name).not.toBe('Half-finished edit');
    const after = await menus.getDraft(locationId);
    expect(after?.document.name).toBe('Half-finished edit');
    expect(after?.document.items.find((i) => i.id === 'salad_caesar')?.available).toBe(false);
    await ok('salad_caesar', true);
  });
});
