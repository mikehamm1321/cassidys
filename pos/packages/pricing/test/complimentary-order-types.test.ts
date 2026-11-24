import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  FulfillmentTypeSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type FulfillmentType,
  type MenuDocument,
  type QuoteOk,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/engine/price';

/**
 * Owner, 2026-11-23: "no free ranch with pizza on a delivery"; wings and garlic twists keep
 * theirs on every order, and a pizza on a pickup or dine-in order keeps its one (the counter
 * hands it over). The limit is data on the grant (`fulfillmentTypes`), read against the
 * quote's order type, never a special case in the engine.
 *
 * Money by hand, from docs/discovery/CASSIDYS_MENU_AND_PRICING.md: Extra Large cheese 26.69,
 * Large cheese 21.89, Extra Large Combination 41.49, wings 10 pc 16.99, Large Garlic Twists
 * 8.99, Bread Sticks 8.49, a sandwich 9.89; tax 9.75%; the delivery fee is 7.00 and taxed.
 */
const shop = cassidysMenu();

const context = (fulfillmentType: FulfillmentType) =>
  PricingContextSchema.parse({
    locationId: 'loc_cassidys',
    at: '2026-11-23T18:00:00-08:00',
    channel: 'COUNTER',
    fulfillmentType,
    ...(fulfillmentType === 'DELIVERY' ? { deliveryZoneId: 'delivery_radius' } : {}),
  });

function quote(
  type: FulfillmentType,
  lines: object[],
  options: { declined?: boolean; menu?: MenuDocument } = {},
): QuoteOk {
  const cart = CartSchema.parse({
    lines,
    ...(options.declined === true ? { declinedComplimentary: ['ranch'] } : {}),
  });
  const r = price(cart, options.menu ?? shop, context(type));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}

/** How many ranch the quote gives; 0 when the order earns none (the rule is not listed). */
const ranch = (q: QuoteOk): number =>
  q.complimentary.find((c) => c.ruleId === 'ranch')?.quantity ?? 0;

const XL_CHEESE = { lineId: 'p', itemId: 'pizza_cheese', variantId: 'xlarge' };
const LARGE_CHEESE = { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large' };
const XL_COMBINATION = { lineId: 'c', itemId: 'pizza_combination', variantId: 'xlarge' };
const WINGS_10 = { lineId: 'w', itemId: 'wings_10', variantId: 'regular' };
const LARGE_TWISTS = { lineId: 't', itemId: 'garlic_twists', variantId: 'large' };
const BREAD_STICKS = { lineId: 'b', itemId: 'breadsticks', variantId: 'regular' };
const COMBO_SANDWICH = {
  lineId: 's',
  itemId: 'sandwich_combo',
  variantId: 'regular',
  modifiers: [{ modifierId: 'side_chips' }, { modifierId: 'sw_american' }],
};

describe('the shop’s menu: which order types each free-ranch grant is given on', () => {
  it('the pizza grant is every order type but delivery; the wings and twists grants have no limit', () => {
    const rule = shop.complimentary.find((r) => r.id === 'ranch');
    expect(rule?.grants.map((g) => [g.kind, g.quantity, g.fulfillmentTypes])).toEqual([
      ['PER_ORDER', 1, ['PICKUP', 'DINE_IN', 'CATERING']],
      ['PER_UNIT', 2, undefined],
      ['PER_UNIT', 1, undefined],
      ['PER_UNIT', 2, undefined],
      ['PER_UNIT', 1, undefined],
    ]);
    expect(rule?.grants[0]?.selector.categoryIds).toEqual(['pizza', 'specialty_pizza']);
    // Every order type there is, less delivery: a new type would have to be decided here.
    expect([...(rule?.grants[0]?.fulfillmentTypes ?? []), 'DELIVERY'].sort()).toEqual(
      [...FulfillmentTypeSchema.options].sort(),
    );
  });
});

describe('free ranch on a delivery (owner, 2026-11-23)', () => {
  it('a delivery with only a pizza earns none: no ranch line at all', () => {
    const q = quote('DELIVERY', [XL_CHEESE]);
    expect(q.complimentary).toEqual([]);
    expect(q.explanation.some((l) => l.startsWith('Free:') || /ranch/i.test(l))).toBe(false);
    // 2669 + 700 fee; tax 9.75% of 3369 = 328.4775 → 328.
    expect(q.totalCents).toBe(2669 + 700 + 328);
  });

  it('a specialty pizza and a split pizza earn none on a delivery either', () => {
    expect(quote('DELIVERY', [XL_COMBINATION]).complimentary).toEqual([]);
    const split = {
      lineId: 'h',
      itemId: 'pizza_cheese',
      variantId: 'xlarge',
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination' },
          { portion: 'RIGHT', itemId: 'pizza_cheese' },
        ],
      },
    };
    expect(quote('DELIVERY', [split]).complimentary).toEqual([]);
    expect(ranch(quote('PICKUP', [split]))).toBe(1);
  });

  it('a delivery with a pizza and 10 wings earns the wings’ 2, and says only why', () => {
    const q = quote('DELIVERY', [LARGE_CHEESE, WINGS_10]);
    expect(q.complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 2,
        declined: false,
        reasons: ['2 with Regular Buffalo Wings, 10 pc'],
        sources: [{ lineId: 'w', quantity: 2 }],
      },
    ]);
    // Owner, 2026-11-24: the explanation no longer names free items; it ends at the total.
    expect(q.explanation.some((l) => /free:|ranch/i.test(l))).toBe(false);
    expect(q.explanation.at(-1)).toBe('Total $50.35');
    // 2189 + 1699 = 3888, + 700 fee; tax 9.75% of 4588 = 447.33 → 447.
    expect(q.totalCents).toBe(3888 + 700 + 447);
  });

  it('wings and garlic twists earn theirs on a delivery with no pizza', () => {
    // 899 + 2 × 849 = 2597 (over the $25.00 minimum); bread sticks earn no ranch.
    const twists = quote('DELIVERY', [LARGE_TWISTS, { ...BREAD_STICKS, quantity: 2 }]);
    expect(ranch(twists)).toBe(2);
    expect(twists.complimentary[0]?.reasons).toEqual(['2 with Large Garlic Twists']);
    // Two orders of 10 wings: 2 each.
    expect(ranch(quote('DELIVERY', [{ ...WINGS_10, quantity: 2 }]))).toBe(4);
    // 5 wings 1, small twists 1 each (3 × 499 + 899 + 2 × 849 = 4094).
    expect(
      ranch(
        quote('DELIVERY', [
          { lineId: 'f', itemId: 'wings_5', variantId: 'regular' },
          { lineId: 'm', itemId: 'garlic_twists', variantId: 'small', quantity: 3 },
          { ...BREAD_STICKS, quantity: 2 },
        ]),
      ),
    ).toBe(4);
  });

  it('the order of 2026-11-23 (10 wings, a Combo Sandwich, an Extra Large Combination): 2, not 3', () => {
    const q = quote('DELIVERY', [WINGS_10, COMBO_SANDWICH, XL_COMBINATION]);
    expect(q.subtotalCents).toBe(6837); // 1699 + 989 + 4149
    expect(ranch(q)).toBe(2);
    expect(q.complimentary[0]?.reasons).toEqual(['2 with Regular Buffalo Wings, 10 pc']);
    // The same food picked up: the pizza's one and the wings' two.
    expect(ranch(quote('PICKUP', [WINGS_10, COMBO_SANDWICH, XL_COMBINATION]))).toBe(3);
  });
});

describe('free ranch off a delivery is as it was', () => {
  it.each(['PICKUP', 'DINE_IN', 'CATERING'] as const)('%s with a pizza: 1', (type) => {
    const q = quote(type, [XL_CHEESE]);
    expect(q.complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 1,
        declined: false,
        reasons: ['1 with the pizza'],
        sources: [{ lineId: 'p', quantity: 1 }],
      },
    ]);
    // 2669; tax 9.75% = 260.2275 → 260. No fee off a delivery.
    expect(q.totalCents).toBe(2669 + 260);
  });

  it.each(['PICKUP', 'DINE_IN', 'CATERING'] as const)('%s with a pizza and 10 wings: 3', (type) => {
    const q = quote(type, [LARGE_CHEESE, WINGS_10]);
    expect(ranch(q)).toBe(3);
    expect(q.complimentary[0]?.reasons).toEqual([
      '1 with the pizza',
      '2 with Regular Buffalo Wings, 10 pc',
    ]);
  });

  it('wings and twists earn the same on every order type', () => {
    for (const type of ['PICKUP', 'DINE_IN', 'CATERING', 'DELIVERY'] as const)
      expect(
        ranch(quote(type, [WINGS_10, LARGE_TWISTS, { ...BREAD_STICKS, quantity: 2 }])),
        type,
      ).toBe(4);
  });
});

describe('an order whose type changes gets the right count on its next quote', () => {
  it('pickup to delivery and back: 3, 2, 3 (the type is the quote’s, not the cart’s)', () => {
    const lines = [LARGE_CHEESE, WINGS_10];
    expect(ranch(quote('PICKUP', lines))).toBe(3);
    expect(ranch(quote('DELIVERY', lines))).toBe(2);
    expect(ranch(quote('PICKUP', lines))).toBe(3);
    // A pizza alone: the line goes away on the delivery and comes back with the pickup.
    expect(ranch(quote('PICKUP', [XL_CHEESE]))).toBe(1);
    expect(quote('DELIVERY', [XL_CHEESE]).complimentary).toEqual([]);
    expect(ranch(quote('DINE_IN', [XL_CHEESE]))).toBe(1);
  });
});

describe('a declined rule', () => {
  it('stays declined on a delivery that still earns some: 0, and says what was turned down', () => {
    const q = quote('DELIVERY', [LARGE_CHEESE, WINGS_10], { declined: true });
    expect(q.complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 0,
        declined: true,
        reasons: ['declined (2 with Regular Buffalo Wings, 10 pc)'],
        sources: [],
      },
    ]);
    // Owner, 2026-11-24: nothing about free items in the explanation, declined or not.
    expect(q.explanation.some((l) => /ranch|declined/i.test(l))).toBe(false);
    expect(q.totalCents).toBe(quote('DELIVERY', [LARGE_CHEESE, WINGS_10]).totalCents);
  });

  it('on a delivery that earns none there is nothing to decline: no line', () => {
    expect(quote('DELIVERY', [XL_CHEESE], { declined: true }).complimentary).toEqual([]);
  });

  it('on a pickup it is as before: 0, declined, the pizza’s one named', () => {
    const q = quote('PICKUP', [XL_CHEESE], { declined: true });
    expect(q.complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 0,
        declined: true,
        reasons: ['declined (1 with the pizza)'],
        sources: [],
      },
    ]);
  });
});

describe('the limit is data on the grant', () => {
  /** The shop's menu with its free-ranch grants changed. */
  const withGrants = (
    change: (grants: MenuDocument['complimentary'][number]['grants']) => void,
  ): MenuDocument => {
    const menu = cassidysMenu();
    const rule = menu.complimentary.find((r) => r.id === 'ranch');
    if (rule === undefined) throw new Error('no ranch rule');
    change(rule.grants);
    return MenuDocumentSchema.parse(menu);
  };

  it('a grant with no list is given on every order type, as before the field existed', () => {
    const unlimited = withGrants((grants) => {
      for (const g of grants) delete g.fulfillmentTypes;
    });
    for (const type of ['PICKUP', 'DINE_IN', 'CATERING', 'DELIVERY'] as const) {
      expect(ranch(quote(type, [XL_CHEESE], { menu: unlimited })), type).toBe(1);
      expect(ranch(quote(type, [LARGE_CHEESE, WINGS_10], { menu: unlimited })), type).toBe(3);
    }
    expect(quote('DELIVERY', [XL_CHEESE], { menu: unlimited }).complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 1,
        declined: false,
        reasons: ['1 with the pizza'],
        sources: [{ lineId: 'p', quantity: 1 }],
      },
    ]);
  });

  it('the limit changes no money: the same delivery with and without it totals the same', () => {
    const unlimited = withGrants((grants) => {
      for (const g of grants) delete g.fulfillmentTypes;
    });
    const lines = [WINGS_10, COMBO_SANDWICH, XL_COMBINATION];
    const now = quote('DELIVERY', lines);
    const before = quote('DELIVERY', lines, { menu: unlimited });
    expect(ranch(before)).toBe(3);
    expect(ranch(now)).toBe(2);
    const money = (q: QuoteOk) => ({
      lines: q.lines,
      adjustments: q.adjustments,
      fees: q.fees,
      taxes: q.taxes,
      subtotalCents: q.subtotalCents,
      discountCents: q.discountCents,
      feeCents: q.feeCents,
      taxCents: q.taxCents,
      totalCents: q.totalCents,
    });
    expect(money(now)).toEqual(money(before));
    // 6837 + 700; tax 9.75% of 7537 = 734.8575 → 735.
    expect(now.totalCents).toBe(6837 + 700 + 735);
  });

  it('any grant can carry a list, of any types: wings on deliveries only', () => {
    const wingsOnDelivery = withGrants((grants) => {
      for (const g of grants) {
        if (g.selector.itemIds.includes('wings_10')) g.fulfillmentTypes = ['DELIVERY'];
      }
    });
    // Pickup: the pizza's 1 and no wings ranch. Delivery: the wings' 2 and no pizza ranch.
    const pickup = quote('PICKUP', [LARGE_CHEESE, WINGS_10], { menu: wingsOnDelivery });
    expect(pickup.complimentary[0]).toMatchObject({ quantity: 1, reasons: ['1 with the pizza'] });
    const delivery = quote('DELIVERY', [LARGE_CHEESE, WINGS_10], { menu: wingsOnDelivery });
    expect(delivery.complimentary[0]).toMatchObject({
      quantity: 2,
      reasons: ['2 with Regular Buffalo Wings, 10 pc'],
    });
    expect(quote('DINE_IN', [WINGS_10], { menu: wingsOnDelivery }).complimentary).toEqual([]);
  });

  it('a list of one type gives it on that type alone', () => {
    const dineInOnly = withGrants((grants) => {
      const pizza = grants.find((g) => g.kind === 'PER_ORDER');
      if (pizza) pizza.fulfillmentTypes = ['DINE_IN'];
    });
    expect(ranch(quote('DINE_IN', [XL_CHEESE], { menu: dineInOnly }))).toBe(1);
    for (const type of ['PICKUP', 'CATERING', 'DELIVERY'] as const)
      expect(quote(type, [XL_CHEESE], { menu: dineInOnly }).complimentary, type).toEqual([]);
  });
});
