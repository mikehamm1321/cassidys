import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { buildOrderingApp, memoryOrderingStore, type OrderingStore } from '../src/index';

/**
 * Audit 2026-11-19 (A6): orders for later placed while the shop is closed now (A6-04), two
 * orders from one phone at the same moment, and what the service refuses at submit.
 */
const HUB_KEY = 'hub-key-for-audit-tests-0123456789abcdef'; // secret-scan: allow (test-only key)
const hub = { authorization: `Bearer ${HUB_KEY}` };
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
/** Open 11:00 to 22:00 every day, shop time (America/Los_Angeles, UTC-8 in November). */
const HOURS = Object.fromEntries(DAYS.map((d) => [d, [{ open: '11:00', close: '22:00' }]]));

// Tuesday 2026-11-10 in Los Angeles.
const TUE_2300 = '2026-11-11T07:00:00Z';
const WED_0900 = '2026-11-11T17:00:00Z';
const WED_1200 = '2026-11-11T20:00:00.000Z';
const WED_2230 = '2026-11-12T06:30:00.000Z';

describe('audit A6 on the ordering service', () => {
  let app: FastifyInstance, store: OrderingStore;
  const clock = fakeClock(TUE_2300);
  const base: MenuDocument = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = base.items.find((i) => i.modifierGroupIds.length === 0);
  const other = base.items.find((i) => i.modifierGroupIds.length === 0 && i.id !== item?.id);
  const lineOf = (it: typeof item, quantity = 1) => ({
    itemId: it?.id ?? '',
    variantId: it?.variants[0]?.id ?? '',
    quantity,
    modifiers: [],
  });
  const cart = { lines: [lineOf(item)], couponCodes: [], declinedComplimentary: [] };
  let version = 0;
  const publish = async (document: MenuDocument) => {
    version += 1;
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: `019a4b2c-0000-7000-8000-${String(version).padStart(12, '0')}`,
        version,
        publishedAt: '2026-11-10T18:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document,
      },
    });
    expect(res.statusCode).toBe(200);
  };
  const beat = () =>
    app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  const quote = (payload: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { fulfillmentType: 'PICKUP', ...payload },
    });
  const order = (over: Record<string, unknown> = {}, phone = '+15035550100') => ({
    cart,
    fulfillment: { type: 'PICKUP' },
    customer: { name: 'Pat Example', phone },
    payment: 'AT_PICKUP',
    expectedTotalCents: 0,
    ...over,
  });
  const place = (payload: object, key = systemIdGen.next(), ip = '203.0.113.7') =>
    app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': key },
      remoteAddress: ip,
      payload,
    });
  const error = (res: Awaited<ReturnType<typeof place>>) =>
    res.json<{ error: { code: string; details?: { errors?: { code: string }[] } } }>().error;
  const later = (scheduledAt: string, total: number) =>
    order({ fulfillment: { type: 'PICKUP', scheduledAt }, expectedTotalCents: total });
  /** What the cart costs (priced with no hours, so at any time of day). */
  let total = 0;

  beforeEach(async () => {
    version = 0;
    clock.set('2026-11-10T22:00:00Z'); // Tuesday 14:00: open
    store = memoryOrderingStore();
    app = buildOrderingApp({ store, clock, ids: systemIdGen, hubKey: HUB_KEY });
    await app.ready();
    await publish({ ...base, hours: HOURS });
    await beat();
    const open = await quote({ cart });
    expect(open.json<{ ok: boolean }>().ok).toBe(true);
    total = open.json<{ totalCents: number }>().totalCents;
    expect(total).toBeGreaterThan(0);
  });
  afterEach(async () => {
    await app.close();
  });

  describe('A6-04: an order for later while the shop is closed now', () => {
    it('tomorrow 12:00, placed at 23:00 tonight, is taken', async () => {
      clock.set(TUE_2300);
      await beat();
      const res = await place(later(WED_1200, total));
      expect([res.statusCode, res.body.slice(0, 200)]).toEqual([201, expect.any(String)]);
    });

    it('12:00, placed at 09:00 before opening, is taken', async () => {
      clock.set(WED_0900);
      await beat();
      expect((await place(later(WED_1200, total))).statusCode).toBe(201);
    });

    it('a quote for that time gives the total tonight; a quote for now says the shop is closed', async () => {
      clock.set(TUE_2300);
      await beat();
      const forLater = await quote({ cart, scheduledAt: WED_1200 });
      expect(forLater.json()).toMatchObject({ ok: true, totalCents: total });
      const now = await quote({ cart });
      expect(now.json<{ ok: boolean; errors: { code: string }[] }>()).toMatchObject({
        ok: false,
        errors: [{ code: 'STORE_CLOSED' }],
      });
      // The time must be a time.
      expect((await quote({ cart, scheduledAt: 'tomorrow' })).statusCode).toBe(400);
    });

    it('an order for now while closed is still refused', async () => {
      clock.set(TUE_2300);
      await beat();
      const res = await place(order({ expectedTotalCents: total }));
      expect(res.statusCode).toBe(422);
      expect(error(res).code).toBe('CART_NOT_PRICEABLE');
      expect(error(res).details?.errors?.map((e) => e.code)).toContain('STORE_CLOSED');
      clock.set(WED_0900);
      await beat();
      expect((await place(order({ expectedTotalCents: total }))).statusCode).toBe(422);
      expect(await store.waiting(new Date(0))).toBe(0);
    });

    it('a time outside opening hours is still refused', async () => {
      clock.set(TUE_2300);
      await beat();
      const res = await place(later(WED_2230, total));
      expect([res.statusCode, error(res).code]).toEqual([422, 'SCHEDULE_CLOSED']);
      clock.set(WED_0900);
      await beat();
      // 10:30, half an hour before opening.
      const early = await place(later('2026-11-11T18:30:00.000Z', total));
      expect([early.statusCode, error(early).code]).toEqual([422, 'SCHEDULE_CLOSED']);
    });
  });

  describe('3a: one phone, two presses at the same moment', () => {
    /**
     * Every store call waits a turn first, as a database does, so the two requests really
     * interleave (the plain memory store answers at once and would hide a race).
     */
    const slow = (inner: OrderingStore): OrderingStore =>
      Object.fromEntries(
        Object.entries(inner).map(([name, fn]) => [
          name,
          async (...args: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return (fn as (...a: unknown[]) => Promise<unknown>)(...args);
          },
        ]),
      ) as unknown as OrderingStore;

    it('makes one order, whatever the order the two requests run in', async () => {
      await app.close();
      const inner = memoryOrderingStore();
      store = slow(inner);
      app = buildOrderingApp({ store, clock, ids: systemIdGen, hubKey: HUB_KEY });
      await app.ready();
      await publish({ ...base, hours: HOURS });
      await beat();
      for (let round = 0; round < 5; round++) {
        await store.closeOverdue(
          new Date(clock.nowMs() + 1),
          new Date(clock.nowMs() + 1),
          clock.now(),
        );
        const phone = `+1503555${String(2000 + round)}`;
        const both = await Promise.all([
          place(order({ expectedTotalCents: total }, phone), systemIdGen.next(), '203.0.113.30'),
          place(order({ expectedTotalCents: total }, phone), systemIdGen.next(), '203.0.113.31'),
        ]);
        const codes = both.map((r) => r.statusCode).sort();
        expect(codes, `round ${String(round)}`).toEqual([201, 409]);
        const refused = both.find((r) => r.statusCode === 409);
        expect(refused && error(refused).code).toBe('ORDER_ALREADY_WAITING');
      }
    });

    it('two different phones at the same moment both get their order', async () => {
      const both = await Promise.all([
        place(order({ expectedTotalCents: total }, '+15035553001'), undefined, '203.0.113.40'),
        place(order({ expectedTotalCents: total }, '+15035553002'), undefined, '203.0.113.41'),
      ]);
      expect(both.map((r) => r.statusCode)).toEqual([201, 201]);
    });
  });

  describe('3b: what is refused at submit', () => {
    it('a total that no longer matches is PRICE_CHANGED, with the new total', async () => {
      const unit = item?.variants[0]?.priceCents ?? 0;
      // The shop raises the price after the customer saw the total.
      await publish({
        ...base,
        hours: HOURS,
        items: base.items.map((i) =>
          i.id === item?.id
            ? {
                ...i,
                variants: i.variants.map((v, n) =>
                  n === 0 ? { ...v, priceCents: unit + 100 } : v,
                ),
              }
            : i,
        ),
      });
      const res = await place(order({ expectedTotalCents: total }));
      expect([res.statusCode, error(res).code]).toEqual([409, 'PRICE_CHANGED']);
      const now = res.json<{ error: { details: { totalCents: number } } }>().error.details
        .totalCents;
      expect(now).toBeGreaterThan(total);
      expect(await store.waiting(new Date(0))).toBe(0);
      expect((await place(order({ expectedTotalCents: now }))).statusCode).toBe(201);
    });

    it('a cart naming an item the newly pushed menu no longer has is refused', async () => {
      expect(other).toBeDefined();
      await publish({
        ...base,
        hours: HOURS,
        items: base.items.filter((i) => i.id !== item?.id),
        // Nothing else may still point at the removed item.
        combos: [],
      });
      const res = await place(order({ expectedTotalCents: total }));
      expect([res.statusCode, error(res).code]).toEqual([422, 'CART_NOT_PRICEABLE']);
      expect(await store.waiting(new Date(0))).toBe(0);
    });
  });
});
