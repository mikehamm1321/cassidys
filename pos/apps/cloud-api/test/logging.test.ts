import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, OnlineOrderPlacedSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  buildOrderingApp,
  memoryOrderingStore,
  safeErrorLog,
  type OrderingStore,
} from '@cassidys/ordering';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';

/**
 * w87: the ordering service is on the internet and holds customers' details for a day. Its
 * log lines never carry a request body, a name, phone, email, address, note, a status
 * token, the hub key, the press key or the visitor's address; a database error is logged by
 * its code only. Every customer field below is a marker that must not appear in any line.
 */
const HUB_KEY = 'hub-key-for-log-tests-MARKERKEY-0123456789'; // secret-scan: allow (test-only key)
const M = {
  name: 'Zzname Markerfamily',
  phone: '+15035557781',
  email: 'markeremail7781@example.test',
  note: 'MARKERNOTE ring twice',
  line1: '77 Markerstreet Way',
  city: 'Markertown',
  postalCode: '97781',
  instructions: 'MARKERGATE code',
  ip: '203.0.113.77',
  key: 'MARKERPRESSKEY-0000-0000-7781',
};

describe('ordering service logs (w87)', () => {
  let app: ReturnType<typeof buildOrderingApp>;
  let lines: string[];
  let failNext: Error | undefined;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const cart = {
    lines: [
      {
        itemId: item?.id ?? '',
        variantId: item?.variants[0]?.id ?? '',
        quantity: 1,
        modifiers: [],
        note: M.note,
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  };
  const hub = { authorization: `Bearer ${HUB_KEY}` };
  const order = (expectedTotalCents: number) => ({
    cart,
    fulfillment: { type: 'PICKUP', note: M.note },
    customer: { name: M.name, phone: M.phone, email: M.email },
    payment: 'AT_PICKUP',
    expectedTotalCents,
  });
  const logged = () => lines.join('\n');
  const assertClean = () => {
    const text = logged();
    for (const marker of [...Object.values(M), HUB_KEY, 'MARKER', 'Markerfamily'])
      expect(text, marker).not.toContain(marker);
  };

  beforeEach(async () => {
    lines = [];
    failNext = undefined;
    const memory = memoryOrderingStore();
    // A store whose next write fails the way PostgreSQL does: the values in its words.
    const store: OrderingStore = {
      ...memory,
      createOrder: (o) => {
        if (failNext !== undefined) {
          const error = failNext;
          failNext = undefined;
          return Promise.reject(error);
        }
        return memory.createOrder(o);
      },
    };
    app = buildOrderingApp({
      store,
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      logger: { level: 'trace', stream: { write: (line) => lines.push(line) } },
    });
    await app.ready();
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: '019a4b2c-0000-7000-8000-00000000aa01',
        version: 1,
        publishedAt: '2026-11-10T18:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document,
      },
    });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  });
  afterEach(async () => {
    await app.close();
  });

  it('an order, its status and the hub hand-off leave no customer data, secret or address in the log', async () => {
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote?phone=%2B15035557781',
      remoteAddress: M.ip,
      payload: { cart, fulfillmentType: 'PICKUP' },
    });
    const total = quote.json<{ totalCents: number }>().totalCents;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      remoteAddress: M.ip,
      headers: { 'idempotency-key': M.key },
      payload: order(total),
    });
    expect(res.statusCode).toBe(201);
    const placed = OnlineOrderPlacedSchema.parse(res.json());
    await app.inject({
      method: 'GET',
      url: `/v1/orders/${placed.orderId}`,
      remoteAddress: M.ip,
      headers: { 'x-order-token': placed.statusToken },
    });
    await app.inject({ method: 'GET', url: '/v1/hub/orders', headers: hub });
    // A refused body with an address in it (an address is for deliveries only).
    await app.inject({
      method: 'POST',
      url: '/v1/orders',
      remoteAddress: M.ip,
      headers: { 'idempotency-key': systemIdGen.next() },
      payload: {
        ...order(total),
        address: {
          line1: M.line1,
          city: M.city,
          postalCode: M.postalCode,
          instructions: M.instructions,
        },
      },
    });
    // Something was logged (the service is not simply silent)...
    expect(lines.length).toBeGreaterThan(5);
    expect(logged()).toContain('/v1/orders');
    // ...and none of it is the customer's, a secret or where the visitor is.
    assertClean();
    expect(logged()).not.toContain(placed.statusToken);
  });

  it('a database error is logged by its code only', async () => {
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart, fulfillmentType: 'PICKUP' },
    });
    failNext = Object.assign(
      new Error(`duplicate key value violates unique constraint "x" for "${M.phone}"`),
      {
        code: '23505',
        detail: `Key (phone)=(${M.phone}) already exists for ${M.name}.`,
        where: `MARKER ${M.email}`,
        parameters: [M.phone, M.name],
      },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': systemIdGen.next() },
      payload: order(quote.json<{ totalCents: number }>().totalCents),
    });
    expect(res.statusCode).toBe(500);
    // The customer is told nothing of it either.
    expect(res.body).not.toContain(M.phone);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('INTERNAL');
    const errorLine = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l['err']);
    expect(errorLine?.['err']).toEqual({
      type: 'DatabaseError',
      code: '23505',
      message: 'database error 23505',
      stack: '',
    });
    assertClean();
  });

  it('what our own code might log under a customer`s field names is blanked', () => {
    app.log.info(
      {
        phone: M.phone,
        order: { customer: { name: M.name, phone: M.phone }, note: M.note },
        request: { cart, address: { line1: M.line1 } },
        body: M.email,
        statusToken: M.key,
      },
      'a careless line',
    );
    expect(logged()).toContain('a careless line');
    assertClean();
  });

  it('the error serializer keeps causes and inner errors, cleaned the same way', () => {
    const database = Object.assign(new Error(`bad value "${M.phone}"`), { code: '22P02' });
    const wrapped = new Error('the order could not be saved', { cause: database });
    const both = new AggregateError([wrapped, 'a thrown string with ' + M.name], 'many');
    const out = JSON.stringify(safeErrorLog(both));
    expect(out).toContain('22P02');
    expect(out).toContain('the order could not be saved');
    expect(out).not.toContain(M.phone);
    expect(out).not.toContain('Markerfamily');
  });
});
