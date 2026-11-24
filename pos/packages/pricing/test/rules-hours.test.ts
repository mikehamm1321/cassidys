import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';
import { inDailyWindow, type LocalParts } from '../src/engine/time';

function base() {
  return menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .topping('pepperoni', { large: 200, medium: 150 })
    .toppingGroup('toppings', ['pepperoni'])
    .pizza('pizza_cheese', {
      name: 'Cheese Pizza',
      prices: { medium: 1299, large: 1599 },
      groups: ['toppings'],
    })
    .pizza('pizza_veggie', {
      name: 'Veggie',
      prices: { medium: 1799, large: 2099 },
      groups: ['toppings'],
      recipe: ['pepperoni'],
    });
}

function withRules(): MenuDocument {
  return base()
    .priceRule('lunch_medium', {
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      startTime: '11:00',
      endTime: '14:00',
      overrides: [
        { itemId: 'pizza_cheese', variantId: 'medium', priceCents: 999 },
        { itemId: 'pizza_veggie', variantId: 'medium', priceCents: 1499 },
      ],
    })
    .priceRule('web_tuesday', {
      days: ['TUE'],
      startTime: '00:00',
      endTime: '23:59',
      channels: ['WEB'],
      overrides: [{ itemId: 'pizza_cheese', variantId: 'medium', priceCents: 899 }],
    })
    .priceRule('late_night', {
      days: ['FRI', 'SAT'],
      startTime: '22:00',
      endTime: '02:00',
      overrides: [{ itemId: 'pizza_cheese', variantId: 'large', priceCents: 1299 }],
    })
    .build();
}

const ctxAt = (at: string, channel = 'COUNTER') =>
  PricingContextSchema.parse({ locationId: 'loc_test', at, channel, fulfillmentType: 'PICKUP' });
const TUE_LUNCH = ctxAt('2026-11-10T12:30:00-08:00');
const TUE_DINNER = ctxAt('2026-11-10T18:30:00-08:00');
const SAT_LATE = ctxAt('2026-11-07T23:30:00-08:00');
const SUN_SMALL_HOURS = ctxAt('2026-11-08T01:30:00-08:00');

function unitOf(
  m: MenuDocument,
  ctx: typeof TUE_LUNCH,
  variantId: string,
  itemId = 'pizza_cheese',
): number {
  const r = price(CartSchema.parse({ lines: [{ itemId, variantId }] }), m, ctx);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.lines[0]?.unitCents ?? -1;
}
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

describe('price rules (M2-T10)', () => {
  it('applies a weekday lunch price in its window and the regular price outside it', () => {
    const m = withRules();
    expect(unitOf(m, TUE_LUNCH, 'medium')).toBe(999);
    expect(unitOf(m, TUE_DINNER, 'medium')).toBe(1299);
    expect(unitOf(m, TUE_LUNCH, 'large')).toBe(1599);
    expect(unitOf(m, ctxAt('2026-11-07T12:30:00-08:00'), 'medium')).toBe(1299); // Saturday
    expect(unitOf(m, ctxAt('2026-11-10T14:00:00-08:00'), 'medium')).toBe(1299); // end is exclusive
    expect(unitOf(m, ctxAt('2026-11-10T11:00:00-08:00'), 'medium')).toBe(999);
  });

  it('restricts by channel and takes the lowest price when rules overlap', () => {
    const m = withRules();
    expect(unitOf(m, ctxAt('2026-11-10T12:30:00-08:00', 'WEB'), 'medium')).toBe(899);
    expect(unitOf(m, ctxAt('2026-11-10T18:30:00-08:00', 'WEB'), 'medium')).toBe(899);
  });

  // Audit A1-06: Friday 01:30 is Thursday night; a FRI/SAT 22:00–02:00 rule must not apply.
  it('an overnight window covers the small hours only of the day after a listed day', () => {
    const m = withRules();
    expect(unitOf(m, ctxAt('2026-11-13T01:30:00-08:00'), 'large')).toBe(1599); // Fri 01:30 (Thu night)
    expect(unitOf(m, ctxAt('2026-11-13T23:00:00-08:00'), 'large')).toBe(1299); // Fri 23:00
    expect(unitOf(m, ctxAt('2026-11-14T01:30:00-08:00'), 'large')).toBe(1299); // Sat 01:30 (Fri night)
    expect(unitOf(m, ctxAt('2026-11-16T01:30:00-08:00'), 'large')).toBe(1599); // Mon 01:30 (Sun night)
    expect(unitOf(m, ctxAt('2026-11-14T02:00:00-08:00'), 'large')).toBe(1599); // end is exclusive
    expect(unitOf(m, ctxAt('2026-11-13T22:00:00-08:00'), 'large')).toBe(1299); // start is inclusive
  });

  it('inDailyWindow: same-day match needs time ≥ start; small hours go to the previous day', () => {
    const at = (day: LocalParts['day'], time: string): LocalParts => ({
      day,
      time,
      date: '2026-11-13',
    });
    const days = ['FRI', 'SAT'] as const;
    expect(inDailyWindow(at('FRI', '01:00'), days, '22:00', '02:00')).toBe(false);
    expect(inDailyWindow(at('SAT', '01:00'), days, '22:00', '02:00')).toBe(true);
    expect(inDailyWindow(at('SUN', '01:00'), days, '22:00', '02:00')).toBe(true);
    expect(inDailyWindow(at('SUN', '22:30'), days, '22:00', '02:00')).toBe(false);
    expect(inDailyWindow(at('FRI', '12:00'), days, '22:00', '02:00')).toBe(false);
    // Every day (no days listed): an overnight window is open every night.
    expect(inDailyWindow(at('FRI', '01:00'), undefined, '22:00', '02:00')).toBe(true);
    expect(inDailyWindow(at('FRI', '01:00'), [], '22:00', '02:00')).toBe(true);
    // Same-day windows are unchanged.
    expect(inDailyWindow(at('FRI', '11:00'), days, '11:00', '14:00')).toBe(true);
    expect(inDailyWindow(at('THU', '11:00'), days, '11:00', '14:00')).toBe(false);
  });

  it('supports windows past midnight', () => {
    const m = withRules();
    expect(unitOf(m, SAT_LATE, 'large')).toBe(1299);
    expect(unitOf(m, SUN_SMALL_HOURS, 'large')).toBe(1299); // Saturday's late-night window spills into Sunday 01:30
    expect(unitOf(m, ctxAt('2026-11-08T03:00:00-08:00'), 'large')).toBe(1599);
  });

  it('labels the override, keeps modifiers unchanged, and applies to half-and-half halves', () => {
    const m = withRules();
    const r = price(
      CartSchema.parse({
        lines: [
          {
            lineId: 'a',
            itemId: 'pizza_cheese',
            variantId: 'medium',
            modifiers: [{ modifierId: 'pepperoni' }],
          },
          {
            lineId: 'b',
            itemId: 'pizza_cheese',
            variantId: 'medium',
            sections: {
              style: 'HALVES',
              parts: [
                { portion: 'LEFT', itemId: 'pizza_veggie' },
                { portion: 'RIGHT', itemId: 'pizza_cheese' },
              ],
            },
          },
        ],
      }),
      m,
      TUE_LUNCH,
    );
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.lines[0]?.components[0]).toEqual({
      kind: 'BASE',
      label: 'Cheese Pizza (Medium), Lunch Medium',
      cents: 999,
    });
    expect(r.lines[0]?.unitCents).toBe(999 + 150);
    expect(r.lines[1]?.unitCents).toBe(1499); // higher of the two lunch prices
  });
});

describe('store hours (M2-T10)', () => {
  const open = base()
    .hours({ MON: [{ open: '11:00', close: '22:00' }], SAT: [{ open: '11:00', close: '01:00' }] })
    .build();

  // Q-27 (owner, 2026-11-23), by his rule of 2026-11-14 for last orders: the hours refuse the
  // website, the phone agent and a marketplace; the counter and a staff-keyed phone order are
  // never blocked (the order screen warns). So the clock is tested on the website's channel.
  const web = (at: string) => ctxAt(at, 'WEB');
  const empty = CartSchema.parse({ lines: [] });

  it('rejects website quotes outside opening hours with the day’s hours in the message', () => {
    expect(errs(price(empty, open, web('2026-11-09T10:30:00-08:00')))).toEqual([
      'STORE_CLOSED: The store is open 11:00–22:00; it is 10:30 now',
    ]);
    expect(errs(price(empty, open, web('2026-11-10T12:00:00-08:00')))).toEqual([
      'STORE_CLOSED: The store is closed on Tuesday; it is 12:00 now',
    ]);
  });

  it.each(['WEB', 'AI_PHONE', 'MARKETPLACE'] as const)(
    'refuses %s outside the hours',
    (channel) => {
      expect(errs(price(empty, open, ctxAt('2026-11-09T10:30:00-08:00', channel)))).toEqual([
        'STORE_CLOSED: The store is open 11:00–22:00; it is 10:30 now',
      ]);
      expect(price(empty, open, ctxAt('2026-11-09T11:00:00-08:00', channel)).ok).toBe(true);
    },
  );

  it.each(['COUNTER', 'PHONE'] as const)(
    'never blocks %s: before opening, at closing time and on a closed day it is priced',
    (channel) => {
      for (const at of [
        '2026-11-09T10:30:00-08:00', // Monday before opening
        '2026-11-09T22:00:00-08:00', // Monday at closing time
        '2026-11-10T12:00:00-08:00', // Tuesday: no hours listed, closed all day
        '2026-11-08T01:30:00-08:00', // Sunday small hours, after Saturday's range ended
      ]) {
        const r = price(
          CartSchema.parse({
            lines: [{ lineId: 'p', itemId: 'pizza_cheese', variantId: 'large' }],
          }),
          open,
          ctxAt(at, channel),
        );
        expect(r.ok, `${channel} at ${at}`).toBe(true);
        expect(r.ok && r.totalCents).toBe(1599);
      }
    },
  );

  it('still tells the counter what else is wrong with the order', () => {
    const r = price(
      CartSchema.parse({ lines: [{ itemId: 'nope', variantId: 'x' }] }),
      open,
      ctxAt('2026-11-10T12:00:00-08:00'),
    );
    expect(errs(r).map((e) => e.split(':')[0])).toEqual(['ITEM_UNKNOWN']);
  });

  it('is open inside hours, including a range that runs past midnight', () => {
    expect(price(empty, open, web('2026-11-09T21:59:00-08:00')).ok).toBe(true);
    expect(price(empty, open, ctxAt('2026-11-07T23:30:00-08:00', 'WEB')).ok).toBe(true);
    expect(price(empty, open, web('2026-11-08T00:30:00-08:00')).ok).toBe(true); // Sunday 00:30 via Saturday's range
    expect(price(empty, open, web('2026-11-08T01:30:00-08:00')).ok).toBe(false); // 01:30 is past 01:00
    // Saturday 00:30 is NOT open: tonight's range starts at 11:00, and Friday has no hours.
    // (The small hours of a day belong to the day before, never to that day's own range.)
    expect(price(empty, open, web('2026-11-07T00:30:00-08:00')).ok).toBe(false);
  });

  it('a menu without hours never closes, and closed-store errors come with line errors', () => {
    expect(price(empty, base().build(), web('2026-11-10T03:00:00-08:00')).ok).toBe(true);
    const r = price(
      CartSchema.parse({ lines: [{ itemId: 'nope', variantId: 'x' }] }),
      open,
      web('2026-11-10T12:00:00-08:00'),
    );
    expect(errs(r).map((e) => e.split(':')[0])).toEqual(['STORE_CLOSED', 'ITEM_UNKNOWN']);
  });
});
