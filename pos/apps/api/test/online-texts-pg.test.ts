import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  type OnlineOrderForHub,
  type OnlineOrderResult,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { FakeMessageProvider } from '../src/messages';
import type { OrderingClient } from '../src/online/intake';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M8-T07b on the real hub: a customer who ticked "Text me when the shop answers" gets one
 * text saying what their page says, only while the shop has texts switched on and a
 * provider is configured; nobody else gets anything, and only one hub process sends.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('order texts in the online flow (M8-T07b)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const location = systemIdGen.next();
  const document = MenuDocumentSchema.parse(placeholderMenuInput(location));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const provider = new FakeMessageProvider();
  let waiting: OnlineOrderForHub[] = [];
  let results: Record<string, OnlineOrderResult> = {};
  let beats: { accepting: boolean; delivery: boolean; texts: boolean }[] = [];
  let menuAtService: string | null = null;
  const client: OrderingClient = {
    heartbeat: (body) => {
      beats.push(body);
      return Promise.resolve({ menuVersionId: menuAtService });
    },
    pushMenu: (menu) => {
      menuAtService = menu.versionId;
      return Promise.resolve();
    },
    orders: () => Promise.resolve(waiting),
    claim: (id) => {
      const order = waiting.find((w) => w.id === id);
      if (order) order.status = 'CLAIMED';
      return Promise.resolve(order ? 'CLAIMED' : 'GONE');
    },
    result: (id, result) => {
      results[id] = result;
      waiting = waiting.filter((w) => w.id !== id);
      return Promise.resolve('OK');
    },
  };
  const webOrder = (
    textOptIn: boolean | undefined,
    itemId = item?.id ?? '',
  ): OnlineOrderForHub => ({
    id: systemIdGen.next(),
    receivedAt: clock.nowIso(),
    status: 'RECEIVED',
    menuVersionId: systemIdGen.next(),
    quotedTotalCents: 1_000_000,
    request: {
      cart: {
        lines: [{ itemId, variantId: item?.variants[0]?.id ?? '', quantity: 1, modifiers: [] }],
        couponCodes: [],
        declinedComplimentary: [],
      },
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Pat Example', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      ...(textOptIn === undefined ? {} : { textOptIn }),
      expectedTotalCents: 1,
    },
  });
  const pass = (hub: FastifyInstance = app) => {
    if (hub.onlineIntake === undefined) throw new Error('intake not configured');
    return hub.onlineIntake.runOnce();
  };
  const switchTexts = (enabled: boolean | null) =>
    (enabled === null
      ? sql`UPDATE locations SET settings = settings - 'customerMessages' WHERE id = ${location}`
      : sql`UPDATE locations SET settings = settings || ${JSON.stringify({ customerMessages: { enabled } })}::jsonb WHERE id = ${location}`
    ).execute(db);
  const queued = (orderId: string) =>
    db
      .selectFrom('customer_messages')
      .select(['kind', 'phone', 'body', 'status'])
      .where('order_id', '=', orderId)
      .execute();
  /** Placed on the website, drafted by the hub, then sent to the kitchen by a cashier. */
  const sentByStaff = async (order: OnlineOrderForHub): Promise<OrderSnapshot> => {
    waiting = [order];
    await pass();
    const draft = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      })
    ).json<OrderSnapshot>();
    const sent = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/submit`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft.revision },
    });
    expect(sent.statusCode).toBe(200);
    expect(await pass()).toMatchObject({ accepted: 1 });
    return sent.json<OrderSnapshot>();
  };
  const hubWith = (messages: { provider?: FakeMessageProvider; loop?: boolean } | undefined) =>
    buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'online_texts',
        STORE_PHONE: '555-0100',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
      ...(messages === undefined ? {} : { messages }),
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_online_texts'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'online_texts',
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
    app = hubWith({ provider, loop: false });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(async () => {
    waiting = [];
    results = {};
    beats = [];
    await switchTexts(true);
    // Every order here is for one number, which may have only 3 texts a day.
    await db.deleteFrom('customer_messages').execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('the heartbeat says texts are on only with the shop`s switch on and a provider configured', async () => {
    await switchTexts(null);
    await pass();
    await switchTexts(false);
    await pass();
    await switchTexts(true);
    await pass();
    expect(beats.map((b) => b.texts)).toEqual([false, false, true]);

    // The same shop with no provider (as every production hub is today): never.
    const plain = hubWith(undefined);
    await plain.ready();
    beats = [];
    await pass(plain);
    expect(beats.map((b) => b.texts)).toEqual([false]);
    expect(plain.customerMessageSender).toBeUndefined();
    await plain.close();
  });

  it('an order a cashier sent is texted once to the customer who asked, in the hub`s words', async () => {
    const order = webOrder(true);
    const sent = await sentByStaff(order);
    const total = sent.quote.ok ? sent.quote.totalCents : -1;
    const dollars = `$${String(Math.trunc(total / 100))}.${String(total % 100).padStart(2, '0')}`;
    expect(await queued(order.id)).toEqual([
      {
        kind: 'ACCEPTED_PICKUP',
        phone: '+15035550100',
        body: `Cassidy's Pizza: order #${String(sent.displayNumber)} is in. Pay ${dollars} at pickup.`,
        status: 'QUEUED',
      },
    ]);
    // The sender this hub started with sends it: once, to that number.
    const before = provider.delivered.size;
    expect(await app.customerMessageSender?.runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(provider.delivered.size).toBe(before + 1);
    expect(provider.calls.at(-1)?.to).toBe('+15035550100');
    expect(await app.customerMessageSender?.runOnce()).toMatchObject({ claimed: 0 });
    expect((await queued(order.id)).map((m) => m.status)).toEqual(['SENT']);
  });

  it('a customer who did not ask gets nothing', async () => {
    const silent = webOrder(undefined);
    await sentByStaff(silent);
    const no = webOrder(false);
    await sentByStaff(no);
    expect(await queued(silent.id)).toEqual([]);
    expect(await queued(no.id)).toEqual([]);
  });

  it('with the shop`s switch off nothing is queued, whatever the order says', async () => {
    await switchTexts(false);
    const order = webOrder(true);
    await sentByStaff(order);
    expect(await queued(order.id)).toEqual([]);
  });

  it('an order the hub refuses by itself is never texted: nobody at the shop decided it', async () => {
    const order = webOrder(true, 'no_such_item');
    waiting = [order];
    expect(await pass()).toMatchObject({ refused: 1 });
    expect(await queued(order.id)).toEqual([]);
    // Nor a draft the hub hands back because nobody confirmed it.
    const unconfirmed = webOrder(true);
    waiting = [unconfirmed];
    await pass();
    clock.advance(10 * 60_000 + 1_000);
    expect(await pass()).toMatchObject({ refused: 1 });
    expect(await queued(unconfirmed.id)).toEqual([]);
    clock.set('2026-11-10T22:00:00Z');
  });

  it('a draft a cashier cancelled is texted as not taken, with the number to call', async () => {
    staff = await refreshLogins(app, staff);
    const order = webOrder(true);
    waiting = [order];
    await pass();
    const draft = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      })
    ).json<OrderSnapshot>();
    const cancelled = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/cancel`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload: { expectedRevision: draft.revision, reason: 'Out of dough' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(await pass()).toMatchObject({ refused: 1 });
    expect(await queued(order.id)).toEqual([
      {
        kind: 'NOT_TAKEN',
        phone: '+15035550100',
        body: "Cassidy's Pizza: sorry, we could not take your order. Please call 555-0100.",
        status: 'QUEUED',
      },
    ]);
    await app.customerMessageSender?.runOnce();
  });

  it('only one hub process sends: a newer one takes over, the older one waits', async () => {
    const order = webOrder(true);
    await sentByStaff(order);
    const other = new FakeMessageProvider();
    const newer = hubWith({ provider: other, loop: false });
    await newer.ready();
    // The lease is taken as the newer hub starts; the older one sees it on its next look.
    clock.advance(3_000);
    expect(await app.customerMessageSender?.runOnce()).toMatchObject({ claimed: 0, sent: 0 });
    expect((await queued(order.id)).map((m) => m.status)).toEqual(['QUEUED']);
    expect(await newer.customerMessageSender?.runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(other.delivered.size).toBe(1);
    await newer.close();
  });

  it('a started hub sends on its own, and a closed one sends nothing more', async () => {
    const own = new FakeMessageProvider();
    // As the hub really starts: nobody runs the sender by hand.
    const running = hubWith({ provider: own });
    await running.ready();
    expect(running.customerMessageSender?.looping).toBe(true);
    const order = webOrder(true);
    await sentByStaff(order);
    // No clock (R-84): the loop is told to look now rather than at its next poll, and the
    // test goes on when the text has reached the phone. Only a running loop hears the nudge:
    // a hub that did not start its own would leave this waiting, and the test would fail.
    running.customerMessageSender?.poke();
    await own.whenDelivered(1);
    // Closing waits for the pass to finish, so the row is marked by now.
    await running.close();
    expect((await queued(order.id)).map((m) => m.status)).toEqual(['SENT']);
    // Closed: its loop has ended (not "has not come round yet"), so nothing more is sent.
    expect(running.customerMessageSender?.looping).toBe(false);
    const late = webOrder(true);
    await sentByStaff(late);
    running.customerMessageSender?.poke();
    expect(running.customerMessageSender?.looping).toBe(false);
    expect(own.calls).toHaveLength(1);
    expect((await queued(late.id)).map((m) => m.status)).toEqual(['QUEUED']);
  });
});
