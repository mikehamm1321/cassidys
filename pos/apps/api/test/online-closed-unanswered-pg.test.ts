import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MenuDocumentSchema, type OnlineOrderForHub, type OrderSummary } from '@cassidys/contracts';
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
import { CLOSED_UNANSWERED_REASON, type OrderingClient } from '../src/online/intake';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Backlog 5 on the real hub: a web draft whose order the website closed unanswered is
 * cancelled through the order's own state machine (an OrderCancelled event with the reason,
 * never a delete) and leaves the POS's web-orders list. An order staff sent is untouched.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('the hub drops web drafts the website closed unanswered (backlog 5)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const location = systemIdGen.next();
  const document = MenuDocumentSchema.parse(placeholderMenuInput(location));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  let listed: OnlineOrderForHub[] = [];
  /** Orders the scripted service closed unanswered. */
  let closed = new Set<string>();
  let reachable = true;
  let menuSent: string | null = null;
  const client: OrderingClient = {
    heartbeat: () =>
      reachable
        ? Promise.resolve({ menuVersionId: menuSent })
        : Promise.reject(new Error('ECONNREFUSED')),
    pushMenu: (menu) => {
      menuSent = menu.versionId;
      return Promise.resolve();
    },
    orders: () => Promise.resolve(listed),
    claim: (id) => {
      if (closed.has(id)) return Promise.resolve('CLOSED');
      const order = listed.find((w) => w.id === id);
      if (order) order.status = 'CLAIMED';
      return Promise.resolve('CLAIMED');
    },
    result: (id) => {
      listed = listed.filter((w) => w.id !== id);
      return Promise.resolve(closed.has(id) ? 'CLOSED' : 'OK');
    },
  };
  const webOrder = (): OnlineOrderForHub => ({
    id: systemIdGen.next(),
    receivedAt: clock.nowIso(),
    status: 'RECEIVED',
    menuVersionId: systemIdGen.next(),
    quotedTotalCents: 1_000_000,
    request: {
      cart: {
        lines: [
          {
            itemId: item?.id ?? '',
            variantId: item?.variants[0]?.id ?? '',
            quantity: 1,
            modifiers: [],
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Test Customer', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 1,
    },
  });
  const pass = () => {
    if (app.onlineIntake === undefined) throw new Error('intake not configured');
    return app.onlineIntake.runOnce();
  };
  const webList = async () => {
    staff = await refreshLogins(app, staff);
    const res = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=DRAFT&channel=WEB',
      headers: staff.cashier.headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ orders: OrderSummary[] }>().orders.map((o) => o.id);
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_online_closed'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'online_closed',
        name: "Cassidy's Pizza",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'online_closed',
        STORE_PHONE: '555-0100',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(() => {
    listed = [];
    closed = new Set();
    reachable = true;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('cancels the draft once, with the reason on its history, and it leaves the web-orders list', async () => {
    const order = webOrder();
    listed = [order];
    expect(await pass()).toMatchObject({ created: 1 });
    expect(await webList()).toContain(order.id);
    // The service closes it and stops listing it.
    listed = [];
    closed.add(order.id);
    expect(await pass()).toMatchObject({ closed: 0 });
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('DRAFT');
    expect(await pass()).toMatchObject({ closed: 1, refused: 0 });
    const after = await app.orders?.get(order.id);
    expect(after?.fulfillmentStatus).toBe('CANCELLED');
    // Through the state machine: one OrderCancelled event by the intake, with the reason.
    const cancels = (await app.orders?.events(order.id))?.filter(
      (e) => e.event.type === 'OrderCancelled',
    );
    expect(cancels).toHaveLength(1);
    expect(cancels?.[0]).toMatchObject({
      deviceId: 'integration:online-ordering',
      employeeId: null,
      event: { type: 'OrderCancelled', reason: CLOSED_UNANSWERED_REASON },
    });
    expect(await webList()).not.toContain(order.id);
    // Idempotent: more passes write nothing more.
    await pass();
    await pass();
    expect(
      (await app.orders?.events(order.id))?.filter((e) => e.event.type === 'OrderCancelled'),
    ).toHaveLength(1);
    expect((await app.orders?.get(order.id))?.revision).toBe(after?.revision);
    // Nothing about the customer went into the order's events.
    expect(JSON.stringify(await app.orders?.events(order.id))).not.toContain('5035550100');
  });

  it('a draft whose order is still listed, one already sent, and any while unreachable are untouched', async () => {
    const waiting = webOrder();
    const sent = webOrder();
    listed = [waiting, sent];
    await pass();
    staff = await refreshLogins(app, staff);
    const draft = await app.orders?.get(sent.id);
    const submitted = await app.inject({
      method: 'POST',
      url: `/v1/orders/${sent.id}/submit`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft?.revision },
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    // The sent order is answered (accepted) and leaves the list; then the service says it
    // closed it anyway: it is a real order now and stays one.
    await pass();
    closed.add(sent.id);
    reachable = false;
    await pass();
    await pass();
    reachable = true;
    await pass();
    await pass();
    expect((await app.orders?.get(waiting.id))?.fulfillmentStatus).toBe('DRAFT');
    const kept = await app.orders?.get(sent.id);
    expect(kept?.fulfillmentStatus).not.toBe('CANCELLED');
    expect(kept?.fulfillmentStatus).not.toBe('DRAFT');
    expect(
      (await app.orders?.events(sent.id))?.some((e) => e.event.type === 'OrderCancelled'),
    ).toBe(false);
  });

  it('a hub back after being unreachable does not cancel a draft until the service says it is closed', async () => {
    const order = webOrder();
    listed = [order];
    await pass();
    reachable = false;
    for (let i = 0; i < 3; i += 1) await pass();
    reachable = true;
    // Still listed when the hub is back: nothing to do.
    for (let i = 0; i < 3; i += 1) await pass();
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('DRAFT');
    // Not listed but the service still holds it (it answers a claim): untouched.
    listed = [];
    for (let i = 0; i < 3; i += 1) await pass();
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('DRAFT');
  });
});
