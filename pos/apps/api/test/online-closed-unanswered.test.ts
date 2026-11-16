import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  OnlineOrderPlacedSchema,
  type OnlineOrderForHub,
  type OrderSnapshot,
  type PublishedMenu,
} from '@cassidys/contracts';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { ApiError } from '../src/errors';
import { httpOrderingClient } from '../src/online/client';
import {
  CLOSED_UNANSWERED_REASON,
  ONLINE_ACTOR,
  OnlineIntake,
  type IntakeOrders,
  type OrderingClient,
} from '../src/online/intake';

/**
 * Backlog 5 (quality review 2026-11-15): the ordering service closes an order the hub
 * claimed and never answered after 12 hours, and stops listing it; the customer is told to
 * call. The hub's draft for it must leave the POS (cancelled, never deleted), and only that:
 * an order a person sent, one the service still holds, and anything while the service is
 * out of reach are left alone.
 */
const ID = '019a4b2c-0000-7000-8000-0000000000b1';
const SENT = '019a4b2c-0000-7000-8000-0000000000b2';
const T0 = '2026-11-10T22:00:30.000Z';
const MENU = { id: '019a4b2c-0000-7000-8000-00000000aa01', version: 4 } as PublishedMenu;

const draftOf = (id: string, over: Partial<OrderSnapshot> = {}): OrderSnapshot =>
  ({
    id,
    revision: 1,
    channel: 'WEB',
    fulfillment: { type: 'PICKUP' },
    paymentStatus: 'UNPAID',
    fulfillmentStatus: 'DRAFT',
    displayNumber: null,
    createdBy: ONLINE_ACTOR,
    createdAt: T0,
    quote: { ok: true, totalCents: 957 },
    ...over,
  }) as unknown as OrderSnapshot;

/** A scripted order book: drafts, and every cancel the intake asked for. */
function orderBook(book: Map<string, OrderSnapshot>, cancels: string[]): IntakeOrders {
  return {
    get: (id) => Promise.resolve(book.get(id)),
    create: () => Promise.reject(new Error('nothing is created in these tests')),
    pickupPrice: () => Promise.reject(new Error('not used')),
    rememberContact: () => Promise.resolve(),
    cancelDraft: (id, expectedRevision, _actor, reason, evenIfTouched) => {
      const current = book.get(id);
      cancels.push(`${id}:${String(expectedRevision)}:${String(evenIfTouched)}:${reason}`);
      if (current?.fulfillmentStatus === 'CANCELLED')
        return Promise.reject(ApiError.conflict('AI_ORDER_CANCELLED', 'x'));
      if (current?.fulfillmentStatus !== 'DRAFT')
        return Promise.reject(ApiError.conflict('AI_ORDER_SENT', 'x'));
      if (current.revision !== expectedRevision)
        return Promise.reject(ApiError.conflict('ORDER_REVISION_CONFLICT', 'x'));
      const next = { ...current, fulfillmentStatus: 'CANCELLED' } as OrderSnapshot;
      book.set(id, next);
      return Promise.resolve(next);
    },
    cancelledByPerson: () => Promise.resolve(false),
    heldDrafts: () =>
      Promise.resolve(
        [...book.values()]
          .filter(
            (o) =>
              o.fulfillmentStatus === 'DRAFT' &&
              o.channel === 'WEB' &&
              o.createdBy.deviceId === ONLINE_ACTOR.deviceId,
          )
          .map((o) => o.id),
      ),
  };
}

describe('a web draft whose order the website closed unanswered leaves the POS (backlog 5)', () => {
  const clock = fakeClock(T0);
  let book: Map<string, OrderSnapshot>;
  let cancels: string[];
  let listed: OnlineOrderForHub[];
  /** What the service says to a claim, by order id (default: still claimed). */
  let claimSays: Record<string, 'CLAIMED' | 'GONE' | 'CLOSED'>;
  let claims: string[];
  let down: boolean;
  /** The service answers the list but not a claim (a dropped connection). */
  let claimFails: boolean;
  let errors: unknown[];

  const client: OrderingClient = {
    heartbeat: () =>
      down
        ? Promise.reject(new Error('ECONNREFUSED'))
        : Promise.resolve({ menuVersionId: MENU.id }),
    pushMenu: () => Promise.resolve(),
    orders: () => (down ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve(listed)),
    claim: (id) => {
      claims.push(id);
      if (down) return Promise.reject(new Error('ECONNREFUSED'));
      if (claimFails) return Promise.reject(new Error('ECONNRESET'));
      return Promise.resolve(claimSays[id] ?? 'CLAIMED');
    },
    result: () => Promise.resolve('OK'),
  };
  const intake = () =>
    new OnlineIntake({
      client,
      orders: orderBook(book, cancels),
      latestMenu: () => Promise.resolve(MENU),
      clock,
      store: { name: "Cassidy's Pizza", phone: '555-0100', timeZone: 'America/Los_Angeles' },
      accepting: () => true,
      onError: (error) => errors.push(error),
    });
  const listedRow = (id: string): OnlineOrderForHub => ({
    id,
    receivedAt: T0,
    status: 'CLAIMED',
    menuVersionId: MENU.id,
    quotedTotalCents: 957,
    request: {
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Test Customer', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 957,
    },
  });

  beforeEach(() => {
    clock.set(T0);
    book = new Map();
    cancels = [];
    listed = [];
    claimSays = {};
    claims = [];
    down = false;
    claimFails = false;
    errors = [];
  });

  it('closed unanswered: the draft is cancelled once, with the reason, after two passes; idempotent', async () => {
    book.set(ID, draftOf(ID));
    claimSays[ID] = 'CLOSED';
    const hub = intake();
    // Missing from one list is not enough.
    expect(await hub.runOnce()).toMatchObject({ reached: true, closed: 0 });
    expect(claims).toEqual([]);
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
    // Missing again: the hub asks the service, which says it closed the order.
    expect(await hub.runOnce()).toMatchObject({ closed: 1, refused: 0, accepted: 0 });
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
    // Even a draft a person had looked at, at the revision the hub read.
    expect(cancels).toEqual([`${ID}:1:true:${CLOSED_UNANSWERED_REASON}`]);
    expect(CLOSED_UNANSWERED_REASON).toBe(
      'Online ordering: the website closed this order unanswered',
    );
    // Further passes change nothing and ask nothing.
    await hub.runOnce();
    await hub.runOnce();
    expect(cancels).toHaveLength(1);
    expect(claims).toEqual([ID]);
    expect(errors).toEqual([]);
  });

  it('a draft whose order the service still lists is untouched (a hub back from being offline)', async () => {
    book.set(ID, draftOf(ID));
    listed = [listedRow(ID)];
    const hub = intake();
    for (let i = 0; i < 4; i += 1) await hub.runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
    expect(cancels).toEqual([]);
  });

  it('a draft missing from the list that the service still holds (the list is capped) is untouched', async () => {
    book.set(ID, draftOf(ID));
    claimSays[ID] = 'CLAIMED';
    const hub = intake();
    for (let i = 0; i < 3; i += 1) await hub.runOnce();
    expect(claims.length).toBeGreaterThan(0);
    expect(cancels).toEqual([]);
    // Any other refusal (answered, expired) is not "closed unanswered" either: staff decide.
    claimSays[ID] = 'GONE';
    await hub.runOnce();
    expect(cancels).toEqual([]);
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
  });

  it('an order a person already sent to the kitchen is never touched', async () => {
    book.set(SENT, draftOf(SENT, { fulfillmentStatus: 'IN_PRODUCTION', revision: 3 }));
    claimSays[SENT] = 'CLOSED';
    const hub = intake();
    for (let i = 0; i < 3; i += 1) await hub.runOnce();
    expect(cancels).toEqual([]);
    expect(book.get(SENT)?.fulfillmentStatus).toBe('IN_PRODUCTION');
  });

  it('with the service out of reach nothing is cancelled, and coming back it starts counting again', async () => {
    book.set(ID, draftOf(ID));
    claimSays[ID] = 'CLOSED';
    const hub = intake();
    await hub.runOnce();
    down = true;
    for (let i = 0; i < 3; i += 1) await hub.runOnce();
    expect(cancels).toEqual([]);
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
    // A service that answers the list but not the claim: still nothing.
    down = false;
    await hub.runOnce();
    claimFails = true;
    await hub.runOnce();
    expect(cancels).toEqual([]);
    claimFails = false;
    await hub.runOnce();
    expect(book.get(ID)?.fulfillmentStatus).toBe('CANCELLED');
  });

  it('a person changing the draft at that moment wins; the next pass looks again', async () => {
    book.set(ID, draftOf(ID));
    claimSays[ID] = 'CLOSED';
    const scripted = orderBook(book, cancels);
    let lostOnce = false;
    const hub = new OnlineIntake({
      client,
      orders: {
        ...scripted,
        // The first cancel loses to a person saving the draft at that moment.
        cancelDraft: (...args) => {
          if (lostOnce) return scripted.cancelDraft(...args);
          lostOnce = true;
          return Promise.reject(ApiError.conflict('ORDER_REVISION_CONFLICT', 'x'));
        },
      },
      latestMenu: () => Promise.resolve(MENU),
      clock,
      store: { name: "Cassidy's Pizza", phone: null, timeZone: 'America/Los_Angeles' },
      accepting: () => true,
      onError: (error) => errors.push(error),
    });
    await hub.runOnce();
    expect(await hub.runOnce()).toMatchObject({ closed: 0 });
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
    expect(await hub.runOnce()).toMatchObject({ closed: 1 });
    expect(errors).toEqual([]);
  });

  it('a late answer refused as closed unanswered never cancels an order the intake did not write', async () => {
    // The listed order is not ours to report on, so the hub answers it; the service says
    // closed. Only a draft this intake wrote would go.
    book.set(ID, draftOf(ID, { createdBy: { deviceId: 'pos:terminal-1', employeeId: null } }));
    listed = [listedRow(ID)];
    client.result = () => Promise.resolve('CLOSED');
    await intake().runOnce();
    client.result = () => Promise.resolve('OK');
    expect(cancels).toEqual([]);
    expect(book.get(ID)?.fulfillmentStatus).toBe('DRAFT');
  });

  it('a row the hub cannot read makes the list incomplete: nothing is asked about', async () => {
    book.set(ID, draftOf(ID));
    claimSays[ID] = 'CLOSED';
    listed = [{ id: 'not-a-row' } as unknown as OnlineOrderForHub];
    const hub = intake();
    for (let i = 0; i < 3; i += 1) await hub.runOnce();
    expect(claims).toEqual([]);
    expect(cancels).toEqual([]);
  });
});

describe('against the real ordering service: closed unanswered and forgotten (backlog 5)', () => {
  const HUB_KEY = 'hub-key-for-tests-0123456789abcdef'; // secret-scan: allow (test-only key)
  const clock = fakeClock('2026-11-10T22:00:00Z');
  let service: FastifyInstance;
  let book: Map<string, OrderSnapshot>;
  let cancels: string[];
  const document = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const menu = {
    id: '019a4b2c-0000-7000-8000-00000000aa01',
    version: 1,
    publishedAt: '2026-11-10T18:00:00.000Z',
    publishedBy: null,
    checksum: 'a'.repeat(64),
    document,
  } satisfies PublishedMenu;
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const wire = httpOrderingClient('https://order.example.test/', HUB_KEY, {
    fetch: async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      const res = await service.inject({
        method: (init?.method ?? 'GET') as 'GET',
        url: url.pathname,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      });
      return new Response(res.body, { status: res.statusCode });
    },
  });
  /** The hub makes its draft as the real intake would; the book is scripted. */
  const orders = (): IntakeOrders => ({
    ...orderBook(book, cancels),
    create: (request, actor) => {
      // Priced within what the customer agreed to, so the draft waits for a person.
      const snapshot = draftOf(request.id ?? '', {
        createdBy: actor,
        createdAt: clock.nowIso(),
        quote: { ok: true, totalCents: 0 } as OrderSnapshot['quote'],
      });
      book.set(snapshot.id, snapshot);
      return Promise.resolve(snapshot);
    },
  });
  const intake = () =>
    new OnlineIntake({
      client: wire,
      orders: orders(),
      latestMenu: () => Promise.resolve(menu),
      clock,
      store: { name: "Cassidy's Pizza", phone: '555-0100', timeZone: 'America/Los_Angeles' },
      accepting: () => true,
    });
  const customerOrders = async (): Promise<string> => {
    const cart = {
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
    };
    const quote = await service.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart, fulfillmentType: 'PICKUP' },
    });
    const res = await service.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': systemIdGen.next() },
      payload: {
        cart,
        fulfillment: { type: 'PICKUP' },
        customer: { name: 'Test Customer', phone: '+15035550100' },
        payment: 'AT_PICKUP',
        expectedTotalCents: quote.json<{ totalCents: number }>().totalCents,
      },
    });
    expect(res.statusCode).toBe(201);
    return OnlineOrderPlacedSchema.parse(res.json()).orderId;
  };

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    book = new Map();
    cancels = [];
    service = buildOrderingApp({ store: memoryOrderingStore(), clock, hubKey: HUB_KEY });
    await service.ready();
  });
  afterEach(async () => {
    await service.close();
  });

  it('the client tells "closed unanswered" and "forgotten" apart from other refusals', async () => {
    await intake().runOnce();
    // An order answered normally is "gone", not "closed unanswered".
    const answered = await customerOrders();
    await wire.claim(answered);
    expect(await wire.result(answered, { outcome: 'REFUSED', reason: 'x' })).toBe('OK');
    expect(await wire.claim(answered)).toBe('GONE');
    const id = await customerOrders();
    expect(await wire.claim(id)).toBe('CLAIMED');
    // Claiming what the hub already holds is fine and changes nothing.
    expect(await wire.claim(id)).toBe('CLAIMED');
    clock.advance(12 * 3_600_000 + 60_000);
    expect(await wire.claim(id)).toBe('CLOSED');
    expect(await wire.result(id, { outcome: 'REFUSED', reason: 'x' })).toBe('CLOSED');
    // Forgotten: an id the service has never heard of.
    expect(await wire.claim(systemIdGen.next())).toBe('CLOSED');
  });

  it('a hub away for 13 hours comes back and takes the stale draft off the POS', async () => {
    const before = intake();
    await before.runOnce();
    const id = await customerOrders();
    expect(await before.runOnce()).toMatchObject({ created: 1 });
    expect(book.get(id)?.fulfillmentStatus).toBe('DRAFT');
    // The hub is switched off; the service closes the order unanswered.
    clock.advance(13 * 3_600_000);
    const after = intake();
    expect(await after.runOnce()).toMatchObject({ reached: true, closed: 0, refused: 0 });
    expect(await after.runOnce()).toMatchObject({ closed: 1, refused: 0 });
    expect(book.get(id)?.fulfillmentStatus).toBe('CANCELLED');
    expect(cancels).toEqual([`${id}:1:true:${CLOSED_UNANSWERED_REASON}`]);
  });

  it('a hub away for two days (the service forgot the order) does the same', async () => {
    const before = intake();
    await before.runOnce();
    const id = await customerOrders();
    await before.runOnce();
    clock.advance(13 * 3_600_000);
    // Someone else's heartbeat closes it; a day later another one forgets it.
    await service.inject({
      method: 'GET',
      url: '/v1/hub/orders',
      headers: { authorization: `Bearer ${HUB_KEY}` },
    });
    clock.advance(25 * 3_600_000);
    const after = intake();
    await after.runOnce();
    await after.runOnce();
    expect(book.get(id)?.fulfillmentStatus).toBe('CANCELLED');
  });
});
