import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type MenuDocumentInput,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

type Policies = NonNullable<MenuDocumentInput['policies']>;

function menu(policies: Partial<Policies> = {}): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 825)
    .category('pizza')
    .category('sides')
    .category('drinks')
    .topping('pepperoni', { large: 200, medium: 150 })
    .toppingGroup('toppings', ['pepperoni'])
    .pizza('pizza_cheese', {
      name: 'Cheese Pizza',
      prices: { medium: 1299, large: 1599 },
      groups: ['toppings'],
    })
    .item('garlic_knots', { name: 'Garlic Knots', categoryId: 'sides', prices: { regular: 599 } })
    .item('soda_2l', { name: '2-Liter Soda', categoryId: 'drinks', prices: { regular: 349 } })
    .zone('zone_a', 300)
    .combo('family_deal', 2499, [
      {
        id: 'pizza',
        name: 'Large pizza',
        eligibleItemIds: ['pizza_cheese'],
        sizeKeys: ['large'],
        includedToppingCount: 1,
      },
      { id: 'drink', name: '2-Liter', eligibleItemIds: ['soda_2l'] },
    ])
    .coupon('save5', {
      code: 'SAVE5',
      description: '$5 off $25',
      type: 'FIXED',
      amountCents: 500,
      minSubtotalCents: 2500,
    })
    .coupon('tenoff', {
      code: 'TENOFF',
      description: '10% off pizza',
      type: 'PERCENT',
      percentBps: 1000,
      appliesTo: { categoryIds: ['pizza'] },
    })
    .coupon('bogo50', {
      code: 'BOGO50',
      description: 'Buy one pizza, second half off',
      type: 'BOGO',
      bogo: { buy: 1, get: 1, discountBps: 5000 },
      appliesTo: { categoryIds: ['pizza'] },
    })
    .coupon('two_large', {
      code: '2LARGE25',
      description: 'Two large pizzas for $25',
      type: 'FIXED_PRICE_SET',
      setPriceCents: 2500,
      setSize: 2,
      appliesTo: { itemIds: ['pizza_cheese'], sizeKeys: ['large'] },
    })
    .coupon('freeknots', {
      code: 'FREEKNOTS',
      description: 'Free garlic knots over $35',
      type: 'FREE_ITEM',
      freeItemId: 'garlic_knots',
      minSubtotalCents: 3500,
    })
    .coupon('freedeliv', {
      code: 'FREEDELIV',
      description: 'Free delivery',
      type: 'FREE_DELIVERY',
      fulfillmentTypes: ['DELIVERY'],
    })
    .coupon('mondaymed', {
      code: 'MONDAYMED',
      description: 'Monday: 15% off medium pizzas',
      type: 'PERCENT',
      percentBps: 1500,
      appliesTo: { itemIds: ['pizza_cheese'], sizeKeys: ['medium'] },
      days: ['MON'],
      automatic: true,
      stackable: true,
    })
    .coupon('expired', {
      code: 'OLD',
      description: 'Old promo',
      type: 'FIXED',
      amountCents: 100,
      endDate: '2026-01-31',
    })
    .coupon('weblaunch', {
      code: 'WEB5',
      description: 'Web launch',
      type: 'FIXED',
      amountCents: 500,
      channels: ['WEB'],
      firstOrderOnly: true,
    })
    .coupon('stack_a', {
      code: 'STACKA',
      description: 'Stackable $1',
      type: 'FIXED',
      amountCents: 100,
      stackable: true,
    })
    .coupon('stack_b', {
      code: 'STACKB',
      description: 'Stackable $2',
      type: 'FIXED',
      amountCents: 200,
      stackable: true,
    })
    .policies(policies)
    .build();
}

const saturday = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const monday = PricingContextSchema.parse({ ...saturday, at: '2026-11-09T18:00:00-08:00' });

interface Line {
  lineId: string;
  itemId: string;
  variantId: string;
  quantity?: number;
  modifiers?: { modifierId: string }[];
  combo?: { comboId: string; instance: string; slotId: string };
}
const L = (lineId: string, itemId: string, variantId: string, extra: Partial<Line> = {}): Line => ({
  lineId,
  itemId,
  variantId,
  ...extra,
});
const LARGE = L('a', 'pizza_cheese', 'large');
const MEDIUM = L('b', 'pizza_cheese', 'medium');
const KNOTS = L('k', 'garlic_knots', 'regular');
const SODA = L('s', 'soda_2l', 'regular');

function quote(
  lines: Line[],
  codes: string[] = [],
  opts: { menu?: MenuDocument; ctx?: typeof saturday; manual?: unknown } = {},
): QuoteResult {
  return price(
    CartSchema.parse({ lines, couponCodes: codes, manualDiscount: opts.manual }),
    opts.menu ?? menu(),
    opts.ctx ?? saturday,
  );
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);
const net = (r: QuoteOk): number => r.subtotalCents - r.discountCents;

describe('coupons (M2-T09)', () => {
  it('FIXED: amount off when the minimum is met, spread across lines, tax on the net', () => {
    const r = ok(quote([LARGE, KNOTS, SODA], ['save5']));
    expect(r.subtotalCents).toBe(1599 + 599 + 349);
    expect(r.adjustments).toEqual([
      {
        id: 'coupon:save5',
        kind: 'COUPON',
        code: 'SAVE5',
        label: '$5 off $25',
        cents: -500,
        lineIds: ['a', 'k', 's'],
        requiresManager: false,
      },
    ]);
    expect(r.lines.reduce((s, l) => s + l.discountCents, 0)).toBe(500);
    expect(net(r)).toBe(2047);
    expect(r.taxCents).toBe(169); // 8.25% of 2047 = 168.88
    expect(r.explanation).toContain('$5 off $25 −$5.00');
    expect(errs(quote([KNOTS], ['SAVE5']))).toEqual([
      'COUPON_NOT_ELIGIBLE: SAVE5 needs a subtotal of at least $25.00',
    ]);
  });

  it('PERCENT with a category selector touches only matching lines', () => {
    const r = ok(
      quote(
        [L('a', 'pizza_cheese', 'large', { modifiers: [{ modifierId: 'pepperoni' }] }), SODA],
        ['TENOFF'],
      ),
    );
    expect(r.adjustments[0]).toMatchObject({ cents: -180, lineIds: ['a'] }); // 10% of 1799 = 179.9
    expect(r.lines.find((l) => l.lineId === 's')?.discountCents).toBe(0);
  });

  it('BOGO discounts the cheapest units of each buy+get group, counting quantities', () => {
    expect(ok(quote([LARGE, MEDIUM], ['BOGO50'])).discountCents).toBe(650); // 50% of 1299 = 649.5
    expect(
      ok(quote([L('a', 'pizza_cheese', 'large', { quantity: 2 })], ['BOGO50'])).discountCents,
    ).toBe(800);
    expect(
      ok(quote([LARGE, MEDIUM, L('c', 'pizza_cheese', 'large')], ['BOGO50'])).discountCents,
    ).toBe(800); // pair (1599,1599) → 800; the 1299 is unpaired
    expect(errs(quote([LARGE], ['BOGO50']))).toEqual([
      'COUPON_NOT_ELIGIBLE: BOGO50 needs 2 qualifying items (buy 1, get 1)',
    ]);
  });

  it('FIXED_PRICE_SET prices each full set at the set price', () => {
    const r = ok(
      quote(
        [LARGE, L('c', 'pizza_cheese', 'large', { modifiers: [{ modifierId: 'pepperoni' }] })],
        ['2LARGE25'],
      ),
    );
    expect(r.discountCents).toBe(1599 + 1799 - 2500);
    expect(net(r)).toBe(2500);
    expect(errs(quote([LARGE], ['2LARGE25']))).toEqual([
      'COUPON_NOT_ELIGIBLE: 2LARGE25 needs 2 qualifying items',
    ]);
    expect(errs(quote([MEDIUM, L('c', 'pizza_cheese', 'medium')], ['2LARGE25']))[0]).toMatch(
      /needs 2 qualifying/,
    ); // mediums excluded by sizeKeys
  });

  it('FREE_ITEM takes the item off when present, otherwise says to add it', () => {
    const r = ok(quote([LARGE, L('c', 'pizza_cheese', 'large'), KNOTS], ['FREEKNOTS']));
    expect(r.adjustments[0]).toMatchObject({ cents: -599, lineIds: ['k'] });
    expect(errs(quote([LARGE, L('c', 'pizza_cheese', 'large'), SODA], ['FREEKNOTS']))[0]).toMatch(
      /add it to the order/,
    );
  });

  it('FREE_DELIVERY is recorded for the fee stage and needs a delivery order', () => {
    const delivery = PricingContextSchema.parse({
      ...saturday,
      fulfillmentType: 'DELIVERY',
      deliveryZoneId: 'zone_a',
    });
    const r = ok(quote([LARGE], ['FREEDELIV'], { ctx: delivery }));
    expect(r.adjustments[0]).toMatchObject({ code: 'FREEDELIV', cents: 0 });
    expect(errs(quote([LARGE], ['FREEDELIV']))).toEqual([
      'COUPON_NOT_ELIGIBLE: FREEDELIV is only for delivery orders',
    ]);
  });

  it('rejects unknown, expired, wrong-channel and first-order-only codes', () => {
    expect(errs(quote([LARGE], ['SAVE55']))).toEqual([
      'COUPON_UNKNOWN: "SAVE55" is not a coupon we recognise',
    ]);
    // Security review S-1 (2026-11-24): this used to expect "did you mean SAVE5". A wrong code
    // names no real one, on any channel: a blank or a single letter listed every code.
    for (const guess of ['SAVE55', 'SAVE', 'S', ' ', 'save5x', 'TENOF']) {
      const unknown = quote([LARGE], [guess]);
      expect(unknown.ok).toBe(false);
      if (unknown.ok) continue;
      // The whole answer: what was typed, where, and nothing from the menu.
      expect(unknown.errors).toEqual([
        {
          code: 'COUPON_UNKNOWN',
          message: `"${guess}" is not a coupon we recognise`,
          path: 'couponCodes.0',
          suggestions: [],
        },
      ]);
    }
    expect(errs(quote([LARGE], ['OLD']))).toEqual(['COUPON_EXPIRED: OLD expired on 2026-01-31']);
    expect(errs(quote([LARGE], ['WEB5']))).toEqual([
      'COUPON_NOT_ELIGIBLE: WEB5 cannot be used via COUNTER',
    ]);
    const web = PricingContextSchema.parse({ ...saturday, channel: 'WEB' });
    expect(errs(quote([LARGE], ['WEB5'], { ctx: web }))).toEqual([
      'COUPON_NOT_ELIGIBLE: WEB5 is for first orders only',
    ]);
    const firstWeb = PricingContextSchema.parse({ ...web, isFirstOrder: true });
    expect(ok(quote([LARGE], ['WEB5'], { ctx: firstWeb })).discountCents).toBe(500);
    expect(errs(quote([LARGE], ['MONDAYMED']))[0]).toMatch(/^COUPON_UNKNOWN/); // automatic deals have no code entry
  });

  it('automatic deals apply by themselves on their day and only to matching sizes', () => {
    const r = ok(quote([LARGE, MEDIUM], [], { ctx: monday }));
    expect(r.adjustments).toEqual([
      {
        id: 'coupon:mondaymed',
        kind: 'AUTOMATIC_DEAL',
        code: 'MONDAYMED',
        label: 'Monday: 15% off medium pizzas',
        cents: -195,
        lineIds: ['b'],
        requiresManager: false,
      },
    ]);
    expect(ok(quote([LARGE, MEDIUM])).adjustments).toEqual([]);
  });

  describe('stacking policy (Q-05)', () => {
    it('default: one order coupon plus line deals; a line already on a deal is skipped by the coupon', () => {
      const r = ok(quote([LARGE, MEDIUM], ['TENOFF'], { ctx: monday }));
      expect(r.adjustments.map((a) => [a.code, a.cents, a.lineIds])).toEqual([
        ['MONDAYMED', -195, ['b']],
        ['TENOFF', -160, ['a']], // 10% of 1599 only; the medium is already discounted
      ]);
      expect(errs(quote([LARGE, MEDIUM], ['TENOFF', 'SAVE5']))).toEqual([
        'COUPON_STACKING: SAVE5 cannot be combined with TENOFF; use one of them',
      ]);
      expect(ok(quote([LARGE, MEDIUM], ['STACKA', 'STACKB'])).discountCents).toBe(300);
    });

    it('ANY lets everything combine, including a coupon over a line deal', () => {
      const any = menu({ couponStacking: 'ANY' });
      const r = ok(quote([LARGE, MEDIUM], ['TENOFF', 'SAVE5'], { menu: any, ctx: monday }));
      expect(r.adjustments.map((a) => a.code)).toEqual(['MONDAYMED', 'TENOFF', 'SAVE5']);
      // TENOFF: 10% of (1599 + (1299 − 195)) = 270.3 → 270
      expect(r.adjustments[1]?.cents).toBe(-270);
    });

    it('NONE ignores automatic deals and accepts a single code', () => {
      const none = menu({ couponStacking: 'NONE' });
      expect(ok(quote([LARGE, MEDIUM], [], { menu: none, ctx: monday })).adjustments).toEqual([]);
      expect(errs(quote([LARGE, MEDIUM], ['STACKA', 'STACKB'], { menu: none }))[0]).toMatch(
        /^COUPON_STACKING/,
      );
    });
  });

  it('lines inside a combo are not discounted again', () => {
    const r = quote(
      [
        L('a', 'pizza_cheese', 'large', {
          combo: { comboId: 'family_deal', instance: '1', slotId: 'pizza' },
        }),
        L('s', 'soda_2l', 'regular', {
          combo: { comboId: 'family_deal', instance: '1', slotId: 'drink' },
        }),
      ],
      ['TENOFF'],
    );
    expect(errs(r)).toEqual([
      'COUPON_NOT_ELIGIBLE: TENOFF does not apply to anything in this order',
    ]);
  });

  it('manual discounts apply last, flag the manager threshold, and never go below zero', () => {
    const small = ok(
      quote([LARGE, KNOTS, SODA], ['SAVE5'], {
        manual: { kind: 'PERCENT', bps: 500, reason: 'late order' },
      }),
    );
    // net after SAVE5: 2547 − 500 = 2047 → 5% = 102.35 → 102
    expect(small.adjustments[1]).toMatchObject({
      kind: 'MANUAL',
      label: 'Manual discount (late order)',
      cents: -102,
      requiresManager: false,
    });
    const big = ok(
      quote([LARGE], [], { manual: { kind: 'AMOUNT', cents: 1000, reason: 'complaint' } }),
    );
    expect(big.adjustments[0]).toMatchObject({ cents: -1000, requiresManager: true });
    expect(big.warnings[0]).toMatch(/manager PIN/);
    const over = ok(quote([SODA], [], { manual: { kind: 'AMOUNT', cents: 5000, reason: 'oops' } }));
    expect(over.discountCents).toBe(349);
    expect(over.totalCents).toBe(0);
  });
});
