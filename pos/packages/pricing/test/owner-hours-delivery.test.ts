import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type Channel } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price, storeStatus } from '../src/index';

/**
 * Owner, 2026-11-23: "Opening hours are 11 am-10 pm Sunday-Thurs, then 11-11 Fri-Sat.
 * Minimum delivery is $25. Fee is taxed." (Q-27, Q-06.) The hours and "taxed" are in the
 * shop's menu; the minimum is on each delivery shape (the back office starts a new one at
 * $25.00, and the menu update turns the old $15.00 placeholder into it).
 */
const TZ = 'America/Los_Angeles';
const menu = cassidysMenu('loc_hub');
const ctx = (at: string, channel: Channel = 'WEB', extra: object = {}) =>
  PricingContextSchema.parse({
    locationId: 'loc_hub',
    at,
    timeZone: TZ,
    channel,
    fulfillmentType: 'PICKUP',
    ...extra,
  });
const cheese = CartSchema.parse({
  lines: [{ lineId: 'p', itemId: 'pizza_cheese', variantId: 'large' }],
});
const taken = (at: string, channel: Channel = 'WEB') => price(cheese, menu, ctx(at, channel)).ok;
const refusal = (at: string) => {
  const r = price(cheese, menu, ctx(at));
  return r.ok ? [] : r.errors.map((e) => e.message);
};

describe('the shop’s opening hours (Q-27)', () => {
  it('are 11:00 to 22:00 Sunday to Thursday and 11:00 to 23:00 Friday and Saturday', () => {
    const early = [{ open: '11:00', close: '22:00' }];
    const late = [{ open: '11:00', close: '23:00' }];
    expect(menu.hours).toEqual({
      SUN: early,
      MON: early,
      TUE: early,
      WED: early,
      THU: early,
      FRI: late,
      SAT: late,
    });
  });

  // 2026-11-22 is a Sunday, 2026-11-26 a Thursday, 2026-11-27 a Friday, 2026-11-28 a Saturday.
  it('the website is refused before 11:00 and taken from 11:00, every day', () => {
    for (const day of ['22', '23', '24', '25', '26', '27', '28']) {
      expect(taken(`2026-11-${day}T10:59:00-08:00`), `the ${day}th at 10:59`).toBe(false);
      expect(taken(`2026-11-${day}T11:00:00-08:00`), `the ${day}th at 11:00`).toBe(true);
    }
    expect(refusal('2026-11-22T10:59:00-08:00')).toEqual([
      'The store is open 11:00–22:00; it is 10:59 now',
    ]);
    expect(refusal('2026-11-27T10:59:00-08:00')).toEqual([
      'The store is open 11:00–23:00; it is 10:59 now',
    ]);
  });

  it('the evening still ends at the last-order times, which are before closing', () => {
    // Owner, 2026-11-14: all orders stop at 9:50 pm on weekdays, 10:50 pm Friday and Saturday.
    expect(taken('2026-11-26T21:49:00-08:00')).toBe(true);
    expect(taken('2026-11-26T21:50:00-08:00')).toBe(false);
    expect(taken('2026-11-27T22:49:00-08:00')).toBe(true);
    expect(taken('2026-11-27T22:50:00-08:00')).toBe(false);
    expect(taken('2026-11-28T22:49:00-08:00')).toBe(true);
    // Thursday 22:30: closed by the hours and past the last order; both are said.
    expect(refusal('2026-11-26T22:30:00-08:00')).toEqual([
      'The store is open 11:00–22:00; it is 22:30 now',
      expect.stringContaining('9:50'),
    ]);
  });

  it('the counter is never blocked: before opening, after closing, in the small hours', () => {
    for (const at of [
      '2026-11-23T08:00:00-08:00',
      '2026-11-23T10:59:00-08:00',
      '2026-11-23T22:00:00-08:00',
      '2026-11-28T23:30:00-08:00',
      '2026-11-29T02:00:00-08:00',
    ]) {
      expect(taken(at, 'COUNTER'), `counter at ${at}`).toBe(true);
      expect(taken(at, 'PHONE'), `staff phone at ${at}`).toBe(true);
    }
  });

  it('the phone agent is told when the shop opens', () => {
    const status = storeStatus(menu.hours, '2026-11-23T09:30:00-08:00', TZ, {
      lastOrder: menu.lastOrder,
    });
    expect(status).toMatchObject({
      open: false,
      hoursKnown: true,
      opensAt: { day: 'MON', time: '11:00', inDays: 0 },
    });
    const friday = storeStatus(menu.hours, '2026-11-27T12:00:00-08:00', TZ, {
      lastOrder: menu.lastOrder,
    });
    expect(friday).toMatchObject({ open: true, closesAt: '23:00' });
  });
});

describe('the delivery minimum and the taxed delivery fee (Q-06)', () => {
  // Owner, 2026-11-23: "for now use a 2 mile radius we will adjust later". The shop's menu
  // has the circle itself: 2 miles around the shop, the $7.00 fee, the $25.00 minimum.
  const delivering = cassidysMenu('loc_hub');

  it('the shop’s menu delivers within 2 miles of the shop: $7.00, $25.00 minimum', () => {
    expect(delivering.delivery.zones).toEqual([
      {
        id: 'delivery_radius',
        name: 'Within 2 miles of the shop',
        feeCents: 700,
        minimumSubtotalCents: 2500,
        shape: {
          kind: 'RADIUS_MILES',
          miles: 2,
          center: { latitude: 36.925226, longitude: -121.763197 },
        },
        active: true,
      },
    ]);
  });

  const deliver = (lines: object[], channel: Channel = 'COUNTER') =>
    price(
      CartSchema.parse({ lines }),
      delivering,
      ctx('2026-11-23T18:00:00-08:00', channel, {
        fulfillmentType: 'DELIVERY',
        deliveryZoneId: 'delivery_radius',
      }),
    );
  const pesto = {
    lineId: 'p',
    itemId: 'pizza_pesto_chicken',
    variantId: 'medium',
    modifiers: [{ modifierId: 'pc_bacon' }],
  };

  it('the shop’s menu says the fee is taxed', () => {
    expect(menu.delivery.feeTaxable).toBe(true);
    expect(delivering.taxCategories[0]).toMatchObject({ id: 'prepared_food', rateBps: 975 });
  });

  it('a Medium Pesto Chicken delivered: $26.79 + $7.00 fee, tax on both, $37.08', () => {
    // Tax 9.75% on 2679 + 700 = 3379 → 329.4525 → 329. Untaxed fee would be 261 (on 2679).
    const q = deliver([pesto]);
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    expect(q.subtotalCents).toBe(2679);
    expect(q.fees).toEqual([
      {
        kind: 'DELIVERY',
        label: 'Delivery fee',
        cents: 700,
        taxable: true,
        taxCategoryId: 'prepared_food',
      },
    ]);
    expect(q.taxes).toEqual([
      { taxCategoryId: 'prepared_food', rateBps: 975, taxableCents: 3379, taxCents: 329 },
    ]);
    expect(q.totalCents).toBe(3708);
    // Owner, 2026-11-23: the area's name is not on the fee line (order screen, driver receipt).
    expect(q.explanation).toContain('Delivery fee $7.00');
    expect(JSON.stringify([q.fees, q.explanation])).not.toContain('Within 2 miles');
  });

  it('the fee is taxed the same on the website and for the phone agent', () => {
    for (const channel of ['WEB', 'AI_PHONE', 'PHONE'] as const) {
      const q = deliver([pesto], channel);
      expect(q.ok && q.totalCents, channel).toBe(3708);
    }
  });

  it('$24.95 of food is under the $25.00 minimum; $25.00 exactly is enough', () => {
    const twists = (quantity: number) => ({
      lineId: 't',
      itemId: 'garlic_twists',
      variantId: 'small',
      quantity,
    });
    const under = deliver([twists(5)]); // 5 × 4.99 = 24.95
    expect(under.ok).toBe(false);
    if (!under.ok)
      expect(under.errors.map((e) => `${e.code}: ${e.message}`)).toEqual([
        'BELOW_DELIVERY_MINIMUM: Delivery to Within 2 miles of the shop needs at least $25.00 of food (currently $24.95)',
      ]);
    // The minimum is on the food, before the fee and the tax: the $7.00 fee does not count.
    const exact = cassidysMenu('loc_hub');
    exact.delivery.zones = structuredClone(delivering.delivery.zones);
    const zone = exact.delivery.zones[0];
    if (zone) zone.minimumSubtotalCents = 2495;
    const at = ctx('2026-11-23T18:00:00-08:00', 'COUNTER', {
      fulfillmentType: 'DELIVERY',
      deliveryZoneId: 'delivery_radius',
    });
    expect(price(CartSchema.parse({ lines: [twists(5)] }), exact, at).ok).toBe(true);
    expect(deliver([twists(6)]).ok).toBe(true); // 29.94
  });
});
