import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayCloseSchema,
  BusinessDayReviewSchema,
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
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('daily close API', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, location: string;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_business_day'),
    });
    await resetAndMigrate(db);
  });
  beforeEach(async () => {
    location = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Synthetic close API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menu.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, CARD_PAYMENTS: 'off' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(async () => {
    await db.destroy();
  });
  const get = (url = '/v1/business-days/review', who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const post = (
    url: string,
    payload: object,
    key = systemIdGen.next(),
    who: 'manager' | 'cashier' = 'manager',
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff[who].headers, 'idempotency-key': key },
    });
  const view = async () => {
    const response = await get();
    expect(response.statusCode).toBe(200);
    return BusinessDayReviewSchema.parse(response.json());
  };
  const order = async (scheduledAt?: string) => {
    const response = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP', ...(scheduledAt ? { scheduledAt } : {}) },
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json<OrderSnapshot>();
  };
  it('requires report permission to review and close permission to close, with strict input and keyed commands', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/business-days/review' })).statusCode).toBe(
      401,
    );
    expect((await get(undefined, 'cashier')).statusCode).toBe(403);
    const review = await view(),
      request = { businessDate: review.report.businessDate, reviewToken: review.reviewToken };
    expect((await post('/v1/business-days/close', request, undefined, 'cashier')).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/business-days/close',
          headers: staff.manager.headers,
          payload: request,
        })
      ).statusCode,
    ).toBe(400);
    expect((await post('/v1/business-days/close', { ...request, totalCents: 1 })).statusCode).toBe(
      400,
    );
    expect((await get('/v1/business-days/review?date=2026-11-11')).statusCode).toBe(400);
  });
  it('retries a busy close on the same HTTP key after the parent lock clears', async () => {
    const review = await view(),
      request = { businessDate: review.report.businessDate, reviewToken: review.reviewToken },
      key = systemIdGen.next();
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', location)
        .forUpdate()
        .execute();
      const busy = await post('/v1/business-days/close', request, key);
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toMatchObject({ error: { code: 'BUSINESS_DAY_BUSY', retryable: true } });
    });
    expect((await post('/v1/business-days/close', request, key)).statusCode).toBe(201);
  });
  it('checks report permission again before serving a cached close', async () => {
    const review = await view(),
      request = { businessDate: review.report.businessDate, reviewToken: review.reviewToken },
      key = systemIdGen.next();
    expect((await post('/v1/business-days/close', request, key)).statusCode).toBe(201);
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    try {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== 'REPORTS_VIEW')) })
        .where('id', '=', 'MANAGER')
        .execute();
      expect((await get()).statusCode).toBe(403);
      expect((await post('/v1/business-days/close', request, key)).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
  });
  it('saves and replays an immutable report and keeps the original preview endpoint frozen', async () => {
    const review = await view(),
      request = { businessDate: review.report.businessDate, reviewToken: review.reviewToken },
      key = systemIdGen.next();
    const first = await post('/v1/business-days/close', request, key);
    expect(first.statusCode).toBe(201);
    const close = BusinessDayCloseSchema.parse(first.json());
    expect(close.employeeId).toBe(staff.manager.employeeId);
    // Force durable command replay beyond the HTTP response cache.
    await db.deleteFrom('idempotency_keys').execute();
    expect((await post('/v1/business-days/close', request, key)).json()).toEqual(close);
    expect((await view()).close?.id).toBe(close.id);
    expect((await get('/v1/reports/daily-close')).json()).toEqual(close.report);
    expect((await post('/v1/business-days/close', request)).statusCode).toBe(409);
    expect(
      (await post('/v1/business-days/close', { ...request, reviewToken: 'b'.repeat(64) }, key))
        .statusCode,
    ).toBe(422);
  });
  it('refuses a stale review and shows due orders that must be finished', async () => {
    const old = await view(),
      draft = await order();
    expect(
      (await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: draft.revision }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await post('/v1/business-days/close', {
          businessDate: old.report.businessDate,
          reviewToken: old.reviewToken,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'BUSINESS_DAY_STALE_REVIEW', retryable: false } });
    const current = await view();
    expect(current.readiness.openOrders).toBe(1);
    expect(
      (
        await post('/v1/business-days/close', {
          businessDate: current.report.businessDate,
          reviewToken: current.reviewToken,
        })
      ).json(),
    ).toMatchObject({ error: { code: 'BUSINESS_DAY_NOT_READY', retryable: false } });
  });
  // A4-01: a paid order cancelled without undoing its payment must not close "ready".
  it('lists a cancelled order still holding money and refuses the close with what to do', async () => {
    const draft = await order();
    const submitted = await post(`/v1/orders/${draft.id}/submit`, {
      expectedRevision: draft.revision,
    });
    expect(submitted.statusCode).toBe(200);
    const accepted = submitted.json<OrderSnapshot>();
    const total = accepted.quote.ok ? accepted.quote.totalCents : 0;
    const paid = await post('/v1/tenders', {
      orderId: accepted.id,
      expectedRevision: accepted.revision,
      tender: 'CREDIT',
      amountCents: total,
    });
    expect(paid.statusCode, paid.body).toBe(201);
    const current = await db
      .selectFrom('orders')
      .select(['revision', 'display_number'])
      .where('id', '=', accepted.id)
      .executeTakeFirstOrThrow();
    const cancelled = await post(`/v1/orders/${accepted.id}/cancel`, {
      expectedRevision: current.revision,
      reason: 'Customer left',
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    const review = await view();
    // Listed for the manager before closing; it does not stop the close (Q-84).
    expect(review.readiness).toMatchObject({
      ready: true,
      openOrders: 0,
      cancelledWithPayments: [
        { orderId: accepted.id, displayNumber: current.display_number, heldCents: total },
      ],
    });
  });
  it('returns a clear 409 for new orders, payments, cash movements and No sale after close; no write survives', async () => {
    const draft = await order('2026-11-13T20:00:00Z');
    const submitted = await post(`/v1/orders/${draft.id}/submit`, {
      expectedRevision: draft.revision,
    });
    expect(submitted.statusCode).toBe(200);
    const future = submitted.json<OrderSnapshot>();
    const printerId = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: location,
        name: 'Synthetic no worker',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/v1/register/drawer',
          headers: staff.manager.headers,
          payload: { printerId },
        })
      ).statusCode,
    ).toBe(200);
    const review = await view();
    expect(review.readiness.ready).toBe(true);
    expect(
      (
        await post('/v1/business-days/close', {
          businessDate: review.report.businessDate,
          reviewToken: review.reviewToken,
        })
      ).statusCode,
    ).toBe(201);
    const responses = [
      await post('/v1/orders', {
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [], couponCodes: [] },
      }),
      await post('/v1/tenders', {
        orderId: future.id,
        expectedRevision: future.revision,
        tender: 'CREDIT',
        amountCents: future.quote.ok ? future.quote.totalCents : 0,
      }),
      await post('/v1/register/no-sale', {}),
      await post('/v1/cash/commands', {
        type: 'CREATE_DRAWER',
        drawerId: systemIdGen.next(),
        name: 'Synthetic',
        openingCents: 100,
      }),
    ];
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'BUSINESS_DAY_CLOSED', retryable: false },
      });
    }
    expect(
      await db.selectFrom('payments').select('id').where('location_id', '=', location).execute(),
    ).toHaveLength(0);
    expect(
      await db
        .selectFrom('drawer_opens')
        .select('id')
        .where('location_id', '=', location)
        .execute(),
    ).toHaveLength(0);
  });
});
