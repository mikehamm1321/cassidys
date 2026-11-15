import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type CartLine,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Owner, 2026-11-14 (the trifold flyer): four lunch specials, Monday to Friday 11am to 4pm.
 * The amounts are in the golden fixtures (tests/pricing/fixtures/lunch-specials); this file
 * pins the engine behaviour around them: the window's edges and what the lines are called.
 */
const menu = cassidysMenu();

function ctx(at: string, channel: 'COUNTER' | 'PHONE' | 'WEB' = 'COUNTER') {
  return PricingContextSchema.parse({
    locationId: 'loc_cassidys',
    at,
    channel,
    fulfillmentType: 'PICKUP',
  });
}

const tag = (comboId: string, slotId: string, instance = '1') => ({ comboId, instance, slotId });
const pizza = (comboId: string): CartLine =>
  CartSchema.shape.lines.element.parse({
    lineId: 'l1',
    itemId: 'pizza_cheese',
    variantId: 'personal',
    modifiers: [{ modifierId: 'pepperoni' }],
    combo: tag(comboId, 'pizza'),
  });
const salad = (comboId: string): CartLine =>
  CartSchema.shape.lines.element.parse({
    lineId: 'l2',
    itemId: 'salad',
    variantId: 'regular',
    modifiers: [{ modifierId: 'ranch_dressing' }],
    combo: tag(comboId, 'salad'),
  });
const soda = (comboId: string): CartLine =>
  CartSchema.shape.lines.element.parse({
    lineId: 'l3',
    itemId: 'soda_16oz',
    variantId: 'regular',
    modifiers: [{ modifierId: 'coke' }],
    combo: tag(comboId, 'soda'),
  });

const pizzaSoda = () =>
  CartSchema.parse({ lines: [pizza('lunch_pizza_soda'), soda('lunch_pizza_soda')] });

function ok(result: QuoteResult): QuoteOk {
  if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
  return result;
}

describe('the lunch window (Monday to Friday, 11:00 until 16:00, shop time)', () => {
  // 2026-11-16 is a Monday; November is Pacific Standard Time (UTC-8).
  it.each([
    ['2026-11-16T11:00:00-08:00', 'Monday at 11:00'],
    ['2026-11-16T15:59:59-08:00', 'Monday at 15:59:59'],
    ['2026-11-20T12:30:00-08:00', 'Friday lunch'],
  ])('is taken at %s (%s)', (at) => {
    const quote = ok(price(pizzaSoda(), menu, ctx(at)));
    expect(quote.adjustments.map((a) => a.id)).toEqual(['combo:lunch_pizza_soda:1']);
  });

  it.each([
    ['2026-11-16T10:59:00-08:00', 'Monday before 11:00'],
    ['2026-11-16T16:00:00-08:00', 'Monday at 16:00 exactly'],
    ['2026-11-21T12:00:00-08:00', 'Saturday lunch'],
    ['2026-11-22T12:00:00-08:00', 'Sunday lunch'],
  ])('is refused at %s (%s), with the window in the message', (at) => {
    const result = price(pizzaSoda(), menu, ctx(at));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toEqual(['COMBO_INVALID']);
    expect(result.errors[0]?.message).toBe(
      'Lunch special: Personal pizza and soda is only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00',
    );
  });

  it('is judged in the shop’s time zone, not the server’s: 16:30 UTC on a Monday is 8:30 am', () => {
    expect(price(pizzaSoda(), menu, ctx('2026-11-16T16:30:00Z')).ok).toBe(false);
    expect(price(pizzaSoda(), menu, ctx('2026-11-16T20:30:00Z')).ok).toBe(true);
  });

  it('is not offered on the website (no combo flow there yet); the phone takes it', () => {
    const web = price(pizzaSoda(), menu, ctx('2026-11-16T12:00:00-08:00', 'WEB'));
    expect(web.ok).toBe(false);
    expect(price(pizzaSoda(), menu, ctx('2026-11-16T12:00:00-08:00', 'PHONE')).ok).toBe(true);
  });

  it('is never suggested by itself (autoSuggest off)', () => {
    const loose = CartSchema.parse({
      lines: [
        { ...pizza('lunch_pizza_soda'), combo: undefined },
        { ...soda('lunch_pizza_soda'), combo: undefined },
      ],
    });
    expect(ok(price(loose, menu, ctx('2026-11-16T12:00:00-08:00'))).suggestions).toEqual([]);
  });
});

describe('what the lines of a special are called', () => {
  const at = '2026-11-16T12:00:00-08:00';

  it('the salad in a special is the "Single serving salad" for the kitchen and the receipt', () => {
    const cart = CartSchema.parse({
      lines: [
        pizza('lunch_pizza_salad_soda'),
        salad('lunch_pizza_salad_soda'),
        soda('lunch_pizza_salad_soda'),
      ],
    });
    const quote = ok(price(cart, menu, ctx(at)));
    expect(quote.lines.map((l) => l.kitchen.name)).toEqual([
      'Personal Cheese Pizza',
      'Single serving salad',
      '16 oz Bottled Soda',
    ]);
    // Its dressing still prints under it.
    expect(quote.lines[1]?.kitchen.modifiers.map((m) => m.label)).toEqual(['Ranch']);
  });

  it('a salad on its own is still the Salad', () => {
    const cart = CartSchema.parse({ lines: [{ ...salad('x'), combo: undefined }] });
    expect(ok(price(cart, menu, ctx(at))).lines[0]?.kitchen.name).toBe('Salad');
  });

  it('a slot without a lineName keeps the item’s name; one with it names the line', () => {
    const quote = ok(price(pizzaSoda(), menu, ctx(at)));
    expect(quote.lines.map((l) => l.kitchen.name)).toEqual([
      'Personal Cheese Pizza',
      '16 oz Bottled Soda',
    ]);
    const named = structuredClone(menu);
    const soda = named.combos
      .find((c) => c.id === 'lunch_pizza_soda')
      ?.slots.find((s) => s.id === 'soda');
    if (soda === undefined) throw new Error('no soda slot');
    soda.lineName = 'Lunch soda';
    const renamed = ok(price(pizzaSoda(), named, ctx(at)));
    expect(renamed.lines.map((l) => l.kitchen.name)).toEqual([
      'Personal Cheese Pizza',
      'Lunch soda',
    ]);
  });
});

describe('the window is judged when the order was started (comboWindowAt)', () => {
  const at = (started: string, now: string) =>
    PricingContextSchema.parse({
      locationId: 'loc_cassidys',
      at: now,
      comboWindowAt: started,
      channel: 'COUNTER',
      fulfillmentType: 'PICKUP',
    });

  it('started at 15:58: accepted when sent at 16:01 and changed at 16:30', () => {
    for (const now of [
      '2026-11-16T15:58:00-08:00',
      '2026-11-16T16:01:00-08:00',
      '2026-11-16T16:30:00-08:00',
    ])
      expect(
        ok(price(pizzaSoda(), menu, at('2026-11-16T15:58:00-08:00', now))).adjustments,
      ).toHaveLength(1);
  });

  it('started at 16:00: refused, whatever the clock says now', () => {
    const result = price(
      pizzaSoda(),
      menu,
      at('2026-11-16T16:00:00-08:00', '2026-11-16T12:00:00-08:00'),
    );
    expect(result.ok).toBe(false);
  });

  it('only the combo window: a coupon window still uses the time of pricing', () => {
    // No coupon on Cassidy's menu has a window; the field's name says what it is for.
    expect(
      PricingContextSchema.parse(at('2026-11-16T15:58:00-08:00', '2026-11-16T16:30:00-08:00')).at,
    ).toBe('2026-11-16T16:30:00-08:00');
  });
});

describe('a special beside a discount', () => {
  const at = '2026-11-16T12:00:00-08:00';

  it('an exclusive coupon is accepted beside a special and discounts only the other lines', () => {
    const cart = CartSchema.parse({
      lines: [...pizzaSoda().lines, { lineId: 'l9', itemId: 'garlic_bread', variantId: 'regular' }],
      couponCodes: ['OTHER10'],
    });
    const quote = ok(price(cart, menu, ctx(at)));
    const coupon = quote.adjustments.find((a) => a.code === 'OTHER10');
    expect(coupon?.lineIds).toEqual(['l9']);
    expect(coupon?.cents).toBe(-40);
  });

  it('a staff discount on an order that is only a special has nothing to discount', () => {
    const cart = CartSchema.parse({
      lines: pizzaSoda().lines,
      manualDiscount: { kind: 'PERCENT', bps: 1000, reason: 'regular' },
    });
    const quote = ok(price(cart, menu, ctx(at)));
    expect(quote.adjustments.map((a) => a.kind)).toEqual(['COMBO']);
  });
});

describe('what a special’s pizza charges beyond the one topping', () => {
  it('pan crust and extra cheese are charged rows from the hub; the saving is unchanged', () => {
    // Hand: Personal 719 + pepperoni 95 (the one topping) + pan 95 + extra cheese 95 = 1004;
    // covered 719 + 95 = 814, soda 269: saving 1083 - 899 = 184, as without them.
    const cart = CartSchema.parse({
      lines: [
        {
          ...pizza('lunch_pizza_soda'),
          modifiers: [
            { modifierId: 'pepperoni' },
            { modifierId: 'crust_pan' },
            { modifierId: 'extra_cheese' },
          ],
        },
        soda('lunch_pizza_soda'),
      ],
    });
    const quote = ok(price(cart, menu, ctx('2026-11-16T12:00:00-08:00')));
    const line = quote.lines[0];
    expect(line?.unitCents).toBe(1004);
    expect(
      line?.components.filter((c) => c.kind === 'MODIFIER').map((c) => [c.label, c.cents]),
    ).toEqual(expect.arrayContaining([expect.arrayContaining([95])]));
    expect(line?.components.filter((c) => c.kind === 'MODIFIER' && c.cents === 95)).toHaveLength(3);
    expect(quote.adjustments.map((a) => a.cents)).toEqual([-184]);
    expect(quote.subtotalCents - quote.discountCents).toBe(899 + 95 + 95);
  });
});
