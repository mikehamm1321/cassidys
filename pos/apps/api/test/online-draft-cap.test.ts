import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  type OnlineOrderForHub,
  type OnlineOrderResult,
  type OrderSnapshot,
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
import { ONLINE_ACTOR, type OrderingClient } from '../src/online/intake';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * N-11 (review finding S-2): the hub's own lock on web drafts. The hub claims every online
 * order within seconds and makes each a WEB draft that waits for a person, so the
 * website's "at most 40 waiting" alone never held while the hub ran. Before a draft is
 * created the hub counts its own open web drafts (written by the intake, still unsent and
 * not cancelled, made within the time the intake answers every order in); at the cap the
 * order is refused with the words the intake already uses ("The shop could not take this
 * order. Please call the shop.") and nothing is created.
 */
const base = testDatabaseBaseUrl();
const NOT_TAKEN = 'The shop could not take this order. Please call the shop.';

describe.skipIf(!base)('the hub does not create web drafts without limit (N-11)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const location = systemIdGen.next();
  const document = MenuDocumentSchema.parse(placeholderMenuInput(location));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  let waiting: OnlineOrderForHub[] = [];
  let results: Record<string, OnlineOrderResult> = {};
  const client: OrderingClient = {
    heartbeat: () => Promise.resolve({ menuVersionId: null }),
    pushMenu: () => Promise.resolve(),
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
  let n = 0;
  const cart = () => ({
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
  });
  const webOrder = (): OnlineOrderForHub => ({
    id: systemIdGen.next(),
    receivedAt: clock.nowIso(),
    status: 'RECEIVED',
    menuVersionId: systemIdGen.next(),
    quotedTotalCents: 1_000_000,
    request: {
      cart: cart(),
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Pat Example', phone: `+1503555${String(4000 + (n += 1))}` },
      payment: 'AT_PICKUP',
      expectedTotalCents: 1,
    },
  });
  const pass = () => {
    if (app.onlineIntake === undefined) throw new Error('intake not configured');
    return app.onlineIntake.runOnce();
  };
  const rowExists = async (id: string) =>
    (await db.selectFrom('orders').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;
  const hubOrder = async (id: string) => {
    const found = await app.orders?.get(id);
    if (found === undefined) throw new Error(`no order ${id}`);
    return found;
  };
  const staffDo = async (id: string, action: 'submit' | 'cancel') => {
    staff = await refreshLogins(app, staff);
    const draft = await hubOrder(id);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/orders/${id}/${action}`,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
      payload:
        action === 'cancel'
          ? { expectedRevision: draft.revision, reason: 'Customer called' }
          : { expectedRevision: draft.revision },
    });
    expect(res.statusCode).toBe(200);
    return res.json<OrderSnapshot>();
  };
  /** Takes every draft of the last test off the board, so each test starts with none open. */
  const clearDrafts = async () => {
    for (const draft of (await app.orders?.list({ statuses: ['DRAFT'], limit: 500 })) ?? [])
      await staffDo(draft.id, 'cancel');
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_online_cap'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'online_cap',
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
        LOCATION_ID: 'online_cap',
        STORE_PHONE: '555-0100',
        ONLINE_ORDERING_MAX_OPEN_DRAFTS: '2',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { client, loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    waiting = [];
    results = {};
    await clearDrafts();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('the setting defaults to the documented 40 and is read like the other numbers', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).ONLINE_ORDERING_MAX_OPEN_DRAFTS).toBe(40);
    expect(
      loadConfig({ NODE_ENV: 'test', ONLINE_ORDERING_MAX_OPEN_DRAFTS: '7' })
        .ONLINE_ORDERING_MAX_OPEN_DRAFTS,
    ).toBe(7);
    expect(() => loadConfig({ NODE_ENV: 'test', ONLINE_ORDERING_MAX_OPEN_DRAFTS: '0' })).toThrow(
      /ONLINE_ORDERING_MAX_OPEN_DRAFTS/,
    );
  });

  it('with the cap at 2, the third order in one pass is refused, nothing is created, and the website is told', async () => {
    const [a, b, c] = [webOrder(), webOrder(), webOrder()];
    waiting = [a, b, c];
    expect(await pass()).toMatchObject({ created: 2, refused: 1 });
    expect((await hubOrder(a.id)).fulfillmentStatus).toBe('DRAFT');
    expect((await hubOrder(b.id)).fulfillmentStatus).toBe('DRAFT');
    expect(await rowExists(c.id)).toBe(false);
    expect(results[c.id]).toEqual({ outcome: 'REFUSED', reason: NOT_TAKEN });
    expect(results[a.id]).toBeUndefined();
    // A later pass counts from the order book: still full, the next one is refused too.
    const d = webOrder();
    waiting = [...waiting, d];
    expect(await pass()).toMatchObject({ created: 0, refused: 1 });
    expect(await rowExists(d.id)).toBe(false);
    expect(results[d.id]).toEqual({ outcome: 'REFUSED', reason: NOT_TAKEN });
  });

  it('an order after a person sent one draft is taken; after a person cancelled one too', async () => {
    const [a, b] = [webOrder(), webOrder()];
    waiting = [a, b];
    expect(await pass()).toMatchObject({ created: 2 });
    await staffDo(a.id, 'submit');
    const c = webOrder();
    waiting = [...waiting, c];
    expect(await pass()).toMatchObject({ created: 1, accepted: 1 });
    expect((await hubOrder(c.id)).fulfillmentStatus).toBe('DRAFT');
    await staffDo(b.id, 'cancel');
    const d = webOrder();
    waiting = [...waiting, d];
    expect(await pass()).toMatchObject({ created: 1 });
    expect((await hubOrder(d.id)).fulfillmentStatus).toBe('DRAFT');
    // Full again (c and d wait): the next is refused.
    const e = webOrder();
    waiting = [...waiting, e];
    expect(await pass()).toMatchObject({ created: 0 });
    expect(await rowExists(e.id)).toBe(false);
  });

  it('only the intake`s own web drafts count: not a counter or phone draft, not a web draft a person started', async () => {
    if (app.orders === undefined) throw new Error('orders not configured');
    const person = { deviceId: 'pos-1', employeeId: null };
    // The last one carries the intake's own name on another channel: the channel alone
    // keeps it out (no such draft is written today; the count must not depend on that).
    const others = [
      ['COUNTER', person],
      ['WEB', person],
      ['PHONE', person],
      ['PHONE', ONLINE_ACTOR],
    ] as const;
    for (const [channel, actor] of others)
      await app.orders.create(
        {
          id: systemIdGen.next(),
          channel,
          fulfillment: { type: 'PICKUP' },
          cart: {
            ...cart(),
            lines: cart().lines.map((l, i) => ({ ...l, lineId: `l-${String(i)}` })),
          },
          isFirstOrder: false,
        },
        actor,
      );
    const [a, b] = [webOrder(), webOrder()];
    waiting = [a, b];
    expect(await pass()).toMatchObject({ created: 2, refused: 0 });
  });

  it('a draft past the time the intake answers in no longer counts (one stuck on a closed day cannot jam the lock)', async () => {
    const [a, b] = [webOrder(), webOrder()];
    waiting = [a, b];
    expect(await pass()).toMatchObject({ created: 2 });
    // The website stops listing them (as if answered elsewhere): the drafts stay DRAFT.
    waiting = [];
    await pass();
    clock.advance(20 * 60_000 + 1_000);
    const c = webOrder();
    waiting = [c];
    expect(await pass()).toMatchObject({ created: 1 });
  });

  it('a claimed order whose draft already exists (a restart) is never refused by the cap', async () => {
    const [a, b] = [webOrder(), webOrder()];
    waiting = [a, b];
    expect(await pass()).toMatchObject({ created: 2 });
    // The same two listed again, as the website does until they are answered.
    expect(await pass()).toMatchObject({ created: 0, refused: 0 });
    expect(results).toEqual({});
  });
});
