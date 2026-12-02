import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  OnlineOrderPlacedSchema,
  OnlineOrderStatusViewSchema,
  type CreateOrderRequest,
  type OrderSnapshot,
  type PublishedMenu,
} from '@cassidys/contracts';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { ApiError } from '../src/errors';
import { httpOrderingClient } from '../src/online/client';
import { OnlineIntake, type IntakeOrders } from '../src/online/intake';

/**
 * M8-T02: the two sides of online ordering against each other. The real ordering service
 * (in this process) and the hub's real intake and HTTP client, with only the hub's order
 * book scripted. A customer orders; the hub takes it; the customer reads the answer.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';

describe('ordering service and hub intake agree (M8-T02)', () => {
  const clock = fakeClock('2026-11-10T22:00:00Z');
  let service: FastifyInstance;
  let book: Map<string, OrderSnapshot>;
  let created: CreateOrderRequest[];
  let sent: { url: string; authorization: string | null }[];
  /** What the scripted hub prices an order at; by default exactly what the service quoted. */
  let hubTotal = 0;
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

  /** The hub's HTTP client, with the network replaced by the service in this process. */
  const overTheWire = (key = HUB_KEY) =>
    httpOrderingClient('https://order.example.test/', key, {
      fetch: async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        const headers = new Headers(init?.headers);
        sent.push({ url: url.toString(), authorization: headers.get('authorization') });
        const res = await service.inject({
          method: (init?.method ?? 'GET') as 'GET',
          url: url.pathname,
          headers: Object.fromEntries(headers.entries()),
          ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
        });
        return new Response(res.body, { status: res.statusCode });
      },
    });
  const orders: IntakeOrders = {
    get: (id) => Promise.resolve(book.get(id)),
    pickupPrice: () => Promise.resolve({ ok: true, totalCents: 0 } as never),
    create: (request, actor) => {
      if (book.has(request.id ?? '')) return Promise.reject(ApiError.conflict('ORDER_EXISTS', 'x'));
      created.push(request);
      const snapshot = {
        id: request.id,
        revision: 1,
        fulfillment: request.fulfillment,
        paymentStatus: 'UNPAID',
        fulfillmentStatus: 'DRAFT',
        displayNumber: null,
        createdBy: actor,
        createdAt: clock.nowIso(),
        quote: { ok: true, totalCents: hubTotal },
      } as unknown as OrderSnapshot;
      book.set(snapshot.id, snapshot);
      return Promise.resolve(snapshot);
    },
    rememberContact: () => Promise.resolve(),
    cancelDraft: (id) => {
      const current = book.get(id);
      if (current === undefined) return Promise.reject(new Error('missing'));
      const next = { ...current, fulfillmentStatus: 'CANCELLED' } as OrderSnapshot;
      book.set(id, next);
      return Promise.resolve(next);
    },
    // Only the intake cancels here.
    cancelledByPerson: () => Promise.resolve(false),
  };
  const intake = (key?: string, errors: unknown[] = []) =>
    new OnlineIntake({
      client: overTheWire(key),
      orders,
      latestMenu: () => Promise.resolve(menu),
      clock,
      store: { name: "Cassidy's Pizza", phone: '555-0100', timeZone: 'America/Los_Angeles' },
      accepting: () => true,
      onError: (error) => errors.push(error),
    });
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
  const customerOrders = async () => {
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
        customer: { name: 'Pat Example', phone: '+15035550100' },
        payment: 'AT_PICKUP',
        expectedTotalCents: quote.json<{ totalCents: number }>().totalCents,
      },
    });
    expect(res.statusCode).toBe(201);
    hubTotal = quote.json<{ totalCents: number }>().totalCents;
    return OnlineOrderPlacedSchema.parse(res.json());
  };
  const customerSees = async (placed: { orderId: string; statusToken: string }) =>
    OnlineOrderStatusViewSchema.parse(
      (
        await service.inject({
          method: 'GET',
          url: `/v1/orders/${placed.orderId}`,
          headers: { 'x-order-token': placed.statusToken },
        })
      ).json(),
    );

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    book = new Map();
    created = [];
    sent = [];
    service = buildOrderingApp({ store: memoryOrderingStore(), clock, hubKey: HUB_KEY });
    await service.ready();
  });
  afterEach(async () => {
    await service.close();
  });

  it('the hub opens the shop online: heartbeat and menu, then customers can order', async () => {
    const closed = await service.inject({ method: 'GET', url: '/v1/store' });
    expect(closed.json<{ accepting: boolean }>().accepting).toBe(false);
    expect(await intake().runOnce()).toMatchObject({ reached: true, menuPushed: true });
    const open = (await service.inject({ method: 'GET', url: '/v1/store' })).json<{
      name: string;
      phone: string;
      accepting: boolean;
    }>();
    expect(open).toMatchObject({ name: "Cassidy's Pizza", phone: '555-0100', accepting: true });
    // The key travels in the Authorization header only, never in an address.
    expect(sent.length).toBeGreaterThan(0);
    for (const call of sent) {
      expect(call.authorization).toBe(`Bearer ${HUB_KEY}`);
      expect(call.url).not.toContain(HUB_KEY);
    }
  });

  it('a customer`s order reaches the hub once and they read the shop`s answer', async () => {
    const hub = intake();
    await hub.runOnce();
    const placed = await customerOrders();
    expect((await customerSees(placed)).status).toBe('RECEIVED');

    expect(await hub.runOnce()).toMatchObject({ created: 1 });
    expect(created[0]).toMatchObject({ id: placed.orderId, channel: 'WEB' });
    expect((await customerSees(placed)).status).toBe('CLAIMED');
    // More passes while staff have not sent it: still one hub order, no answer.
    await hub.runOnce();
    await hub.runOnce();
    expect(created).toHaveLength(1);

    const draft = book.get(placed.orderId);
    if (draft) book.set(draft.id, { ...draft, fulfillmentStatus: 'ACCEPTED', displayNumber: 41 });
    expect(await hub.runOnce()).toMatchObject({ accepted: 1 });
    expect(await customerSees(placed)).toMatchObject({
      status: 'ACCEPTED',
      displayNumber: 41,
      totalCents: hubTotal,
    });
    // Nothing is left for the hub, and a further pass changes nothing.
    expect(await hub.runOnce()).toMatchObject({ created: 0, accepted: 0, refused: 0 });
  });

  it('a service that lost its menu (a restart) gets it again on the next pass', async () => {
    const hub = intake();
    await hub.runOnce();
    await service.close();
    service = buildOrderingApp({ store: memoryOrderingStore(), clock, hubKey: HUB_KEY });
    await service.ready();
    expect((await service.inject({ method: 'GET', url: '/v1/menu' })).statusCode).toBe(503);
    expect(await hub.runOnce()).toMatchObject({ menuPushed: true });
    expect((await service.inject({ method: 'GET', url: '/v1/menu' })).statusCode).toBe(200);
    expect((await hub.runOnce()).menuPushed).toBe(false);
  });

  it('never follows a redirect with the key, and says only the status when refused', async () => {
    let asked: RequestInit | undefined;
    const client = httpOrderingClient('https://order.example.test', HUB_KEY, {
      fetch: (_input, init) => {
        asked = init;
        return Promise.resolve(new Response('secret body: do not log me', { status: 500 }));
      },
    });
    const failure = await client
      .heartbeat({ accepting: true, delivery: false, texts: false })
      .catch((e: unknown) => e);
    expect(asked?.redirect).toBe('error');
    expect(String(failure)).toMatch(/500/);
    expect(String(failure)).not.toContain('secret body');
    expect(String(failure)).not.toContain(HUB_KEY);
  });

  it('says it can text only when it can: a service from before order texts still takes its heartbeat (M8-T07b)', async () => {
    const sent: unknown[] = [];
    const client = httpOrderingClient('https://order.example.test', HUB_KEY, {
      fetch: (_input, init) => {
        sent.push(typeof init?.body === 'string' ? JSON.parse(init.body) : null);
        return Promise.resolve(Response.json({ menuVersionId: null }));
      },
    });
    await client.heartbeat({ accepting: true, delivery: false, texts: false });
    await client.heartbeat({ accepting: true, delivery: true, texts: true });
    // An older service refuses a field it does not know, and the shop would look closed.
    expect(sent).toEqual([
      { accepting: true, delivery: false },
      { accepting: true, delivery: true, texts: true },
    ]);
  });

  it('an order the hub was too late for is never created at the shop', async () => {
    const hub = intake();
    await hub.runOnce();
    const placed = await customerOrders();
    // The hub was busy or away for five minutes, then comes back.
    clock.advance(5 * 60_000);
    await hub.runOnce();
    expect(created).toEqual([]);
    expect((await customerSees(placed)).status).toBe('EXPIRED');
  });

  it('a hub with the wrong key reaches nothing and creates nothing', async () => {
    const errors: unknown[] = [];
    await intake().runOnce();
    await customerOrders();
    const stranger = intake('not-the-hub-key-0123456789abcdefgh', errors);
    expect(await stranger.runOnce()).toMatchObject({ reached: false, created: 0 });
    expect(created).toEqual([]);
    // What is logged about it names the status, never the key.
    expect(String(errors[0])).toMatch(/401/);
    expect(String(errors[0])).not.toContain('not-the-hub-key');
  });
});
