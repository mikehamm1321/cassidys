import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type Channel,
  type FulfillmentType,
  type MenuDocument,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * w68: last-order times. The owner: "on weekdays we stop taking orders for delivery at 9pm,
 * and all orders at 9:50 pm. Weekends at 10 pm and 10:50 pm." Weekends are Friday and
 * Saturday nights. Expected answers are worked out by hand from that sentence.
 * 2026-11-09 is a Monday; the shop is on Pacific time (-08:00 in November).
 */
const lastOrder: MenuDocument['lastOrder'] = {
  SUN: { allOrders: '21:50', delivery: '21:00' },
  MON: { allOrders: '21:50', delivery: '21:00' },
  TUE: { allOrders: '21:50', delivery: '21:00' },
  WED: { allOrders: '21:50', delivery: '21:00' },
  THU: { allOrders: '21:50', delivery: '21:00' },
  FRI: { allOrders: '22:50', delivery: '22:00' },
  SAT: { allOrders: '22:50', delivery: '22:00' },
};

const menu = (): MenuDocument => ({
  ...menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .pizza('pizza_cheese', { name: 'Cheese Pizza', prices: { medium: 1299 } })
    .zone('zone_home', 700)
    .build(),
  lastOrder,
});

const quote = (
  at: string,
  channel: Channel = 'WEB',
  fulfillmentType: FulfillmentType = 'PICKUP',
  doc: MenuDocument = menu(),
): QuoteResult =>
  price(
    CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'medium' }] }),
    doc,
    PricingContextSchema.parse({
      locationId: 'loc_test',
      at,
      channel,
      fulfillmentType,
      ...(fulfillmentType === 'DELIVERY' ? { deliveryZoneId: 'zone_home' } : {}),
    }),
  );
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

describe('last-order times (w68)', () => {
  it('a weekday pickup is taken until 9:50 pm and refused from 9:50 pm, online', () => {
    expect(quote('2026-11-10T21:49:00-08:00').ok).toBe(true);
    expect(errs(quote('2026-11-10T21:50:00-08:00'))).toEqual([
      'STORE_CLOSED: We stop taking orders at 9:50 pm',
    ]);
    expect(quote('2026-11-10T09:00:00-08:00').ok).toBe(true);
  });

  it('a weekday delivery stops at 9:00 pm, pickup carries on', () => {
    expect(quote('2026-11-10T20:59:00-08:00', 'WEB', 'DELIVERY').ok).toBe(true);
    expect(errs(quote('2026-11-10T21:00:00-08:00', 'WEB', 'DELIVERY'))).toEqual([
      'STORE_CLOSED: We stop taking delivery orders at 9:00 pm',
    ]);
    expect(quote('2026-11-10T21:00:00-08:00', 'WEB', 'PICKUP').ok).toBe(true);
    // Past both: delivery is refused with the delivery wording only once the delivery time passed.
    expect(errs(quote('2026-11-10T21:50:00-08:00', 'WEB', 'DELIVERY'))).toEqual([
      'STORE_CLOSED: We stop taking delivery orders at 9:00 pm',
    ]);
  });

  it('Friday and Saturday nights run an hour later', () => {
    for (const day of ['2026-11-13', '2026-11-14']) {
      expect(quote(`${day}T21:55:00-08:00`).ok, day).toBe(true);
      expect(quote(`${day}T22:49:00-08:00`).ok, day).toBe(true);
      expect(errs(quote(`${day}T22:50:00-08:00`)), day).toEqual([
        'STORE_CLOSED: We stop taking orders at 10:50 pm',
      ]);
      expect(quote(`${day}T21:59:00-08:00`, 'WEB', 'DELIVERY').ok, day).toBe(true);
      expect(errs(quote(`${day}T22:00:00-08:00`, 'WEB', 'DELIVERY')), day).toEqual([
        'STORE_CLOSED: We stop taking delivery orders at 10:00 pm',
      ]);
    }
    // Sunday 2026-11-15 is a weekday night again.
    expect(errs(quote('2026-11-15T21:50:00-08:00'))).toHaveLength(1);
  });

  it('after midnight counts as the night before, until the 04:00 cut-off', () => {
    // 00:30 Saturday is still Friday night: past Friday's 22:50.
    expect(errs(quote('2026-11-14T00:30:00-08:00'))).toEqual([
      'STORE_CLOSED: We stop taking orders at 10:50 pm',
    ]);
    // 03:59 Saturday still Friday night; 04:00 is Saturday's day, taking orders again.
    expect(quote('2026-11-14T03:59:00-08:00').ok).toBe(false);
    expect(quote('2026-11-14T04:00:00-08:00').ok).toBe(true);
    // Monday 00:30 is Sunday night.
    expect(errs(quote('2026-11-09T00:30:00-08:00', 'WEB', 'DELIVERY'))).toEqual([
      'STORE_CLOSED: We stop taking delivery orders at 9:00 pm',
    ]);
  });

  it('a limit written after midnight still allows the small hours of that night', () => {
    const late = { ...menu(), lastOrder: { FRI: { allOrders: '01:00' } } };
    expect(quote('2026-11-14T00:30:00-08:00', 'WEB', 'PICKUP', late).ok).toBe(true);
    expect(quote('2026-11-14T01:00:00-08:00', 'WEB', 'PICKUP', late).ok).toBe(false);
    expect(quote('2026-11-13T23:00:00-08:00', 'WEB', 'PICKUP', late).ok).toBe(true);
  });

  it('the counter and a staff-keyed phone order are never refused; the phone agent is', () => {
    const late = '2026-11-10T23:30:00-08:00';
    expect(quote(late, 'COUNTER').ok).toBe(true);
    expect(quote(late, 'COUNTER', 'DELIVERY').ok).toBe(true);
    expect(quote(late, 'PHONE').ok).toBe(true);
    expect(quote(late, 'AI_PHONE').ok).toBe(false);
    expect(quote(late, 'AI_PHONE', 'DELIVERY').ok).toBe(false);
    expect(quote(late, 'MARKETPLACE').ok).toBe(false);
    expect(quote('2026-11-10T21:40:00-08:00', 'AI_PHONE').ok).toBe(true);
  });

  it('a day with no entry, or a menu with none, has no limit', () => {
    const noTue = { ...menu(), lastOrder: { MON: { allOrders: '21:50' } } };
    expect(quote('2026-11-10T23:30:00-08:00', 'WEB', 'PICKUP', noTue).ok).toBe(true);
    const none = { ...menu(), lastOrder: {} };
    expect(quote('2026-11-10T23:30:00-08:00', 'WEB', 'PICKUP', none).ok).toBe(true);
  });

  it('a delivery time later than the all-orders time is the all-orders time', () => {
    const odd = { ...menu(), lastOrder: { TUE: { allOrders: '21:00', delivery: '22:00' } } };
    expect(errs(quote('2026-11-10T21:00:00-08:00', 'WEB', 'DELIVERY', odd))).toEqual([
      'STORE_CLOSED: We stop taking orders at 9:00 pm',
    ]);
  });

  it('the limit is the shop clock through daylight-saving changes', () => {
    // Fall back, Sunday 2026-11-01: 21:49 PST is 05:49Z, 21:50 PST is 05:50Z.
    expect(quote('2026-11-02T05:49:00Z').ok).toBe(true);
    expect(quote('2026-11-02T05:50:00Z').ok).toBe(false);
    // The night of the repeated hour: 01:30 PDT and 01:30 PST are both Saturday night's.
    expect(quote('2026-11-01T08:30:00Z').ok).toBe(false); // 01:30 PDT Sunday
    expect(quote('2026-11-01T09:30:00Z').ok).toBe(false); // 01:30 PST Sunday
    // Spring forward, Sunday 2026-03-08: 21:49 PDT is 04:49Z the next day.
    expect(quote('2026-03-09T04:49:00Z').ok).toBe(true);
    expect(quote('2026-03-09T04:50:00Z').ok).toBe(false);
    // Monday 2026-03-09 morning is PDT (-07:00): 10:00 local is fine.
    expect(quote('2026-03-09T17:00:00Z').ok).toBe(true);
  });

  it('money is untouched: the same cart totals the same on time', () => {
    const a = quote('2026-11-10T12:00:00-08:00', 'WEB');
    const b = quote('2026-11-10T12:00:00-08:00', 'COUNTER');
    expect(a.ok && b.ok && a.totalCents === b.totalCents).toBe(true);
  });
});
