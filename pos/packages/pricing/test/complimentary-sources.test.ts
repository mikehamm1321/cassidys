import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  QuoteOkSchema,
  type FulfillmentType,
  type MenuDocument,
  type QuoteOk,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/engine/price';

/**
 * Owner, 2026-11-24, about free ranch: "Remove from everything except the delivery receipts,
 * they should be line items under the wings or twists, just like those other items are but
 * without a price, tied to the wings and twist."
 *
 * So the quote says which line earned each free item (`sources`): a per-unit grant on each
 * earning line, already multiplied by that line's quantity; a per-order grant on the first
 * line that earns it. The total `quantity` is the sum of the sources. Nothing here is money.
 *
 * Counts by hand from docs/discovery/CASSIDYS_MENU_AND_PRICING.md §5: 2 per order of 10
 * wings, 1 per 5 wings, 2 per Large Garlic Twists, 1 per Small; 1 for the order when it has
 * a pizza, on pickup, dine-in and catering only. Prices: Extra Large cheese 26.69, Large
 * cheese 21.89, Extra Large Combination 41.49, wings 10 pc 16.99, wings 5 pc 8.99, Large
 * Garlic Twists 8.99, Small 4.99, Bread Sticks 8.49; tax 9.75%; delivery fee 7.00, taxed.
 */
const shop = cassidysMenu();

const context = (fulfillmentType: FulfillmentType) =>
  PricingContextSchema.parse({
    locationId: 'loc_cassidys',
    at: '2026-11-24T18:00:00-08:00',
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

const ranch = (q: QuoteOk) => q.complimentary.find((c) => c.ruleId === 'ranch');

const XL_CHEESE = { lineId: 'p', itemId: 'pizza_cheese', variantId: 'xlarge' };
const LARGE_CHEESE = { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large' };
const XL_COMBINATION = { lineId: 'c', itemId: 'pizza_combination', variantId: 'xlarge' };
const WINGS_10 = { lineId: 'w', itemId: 'wings_10', variantId: 'regular' };
const WINGS_5 = { lineId: 'f', itemId: 'wings_5', variantId: 'regular' };
const LARGE_TWISTS = { lineId: 't', itemId: 'garlic_twists', variantId: 'large' };
const SMALL_TWISTS = { lineId: 'm', itemId: 'garlic_twists', variantId: 'small' };
const BREAD_STICKS = { lineId: 'b', itemId: 'breadsticks', variantId: 'regular' };
const RANCH_SIDE = { lineId: 'r', itemId: 'sd_ranch', variantId: 'regular' };

describe('a per-unit grant names each line that earned it', () => {
  it('a delivery with a pizza and 10 wings: 2, from the wings line', () => {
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
  });

  it('two orders of 10 wings on one line: 4, already multiplied by the line’s quantity', () => {
    const q = quote('DELIVERY', [{ ...WINGS_10, quantity: 2 }]);
    expect(ranch(q)?.quantity).toBe(4);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'w', quantity: 4 }]);
  });

  it('wings and twists each name their own line, in the quote’s line order', () => {
    // 899 + 1699 + 2 × 849 = 4296; bread sticks earn none and are no source.
    const q = quote('DELIVERY', [LARGE_TWISTS, WINGS_10, { ...BREAD_STICKS, quantity: 2 }]);
    expect(ranch(q)?.quantity).toBe(4);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 't', quantity: 2 },
      { lineId: 'w', quantity: 2 },
    ]);
  });

  it('5 wings 1; three small twists 3; a large twists 2', () => {
    // 899 + 3 × 499 + 899 = 3295.
    const q = quote('DELIVERY', [WINGS_5, { ...SMALL_TWISTS, quantity: 3 }, LARGE_TWISTS]);
    expect(ranch(q)?.quantity).toBe(6);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 'f', quantity: 1 },
      { lineId: 'm', quantity: 3 },
      { lineId: 't', quantity: 2 },
    ]);
  });

  it('two separate lines of 10 wings are two sources', () => {
    const q = quote('DELIVERY', [
      { ...WINGS_10, lineId: 'w1' },
      { ...WINGS_10, lineId: 'w2', quantity: 3 },
    ]);
    expect(ranch(q)?.quantity).toBe(8);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 'w1', quantity: 2 },
      { lineId: 'w2', quantity: 6 },
    ]);
  });

  it('a line with no id of its own is named as the quote names it (line-N)', () => {
    const q = quote('DELIVERY', [
      { itemId: 'pizza_cheese', variantId: 'large' },
      { itemId: 'wings_10', variantId: 'regular' },
    ]);
    expect(q.lines.map((l) => l.lineId)).toEqual(['line-1', 'line-2']);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'line-2', quantity: 2 }]);
  });

  it('a Ranch bought from Sides is a priced line and earns nothing', () => {
    const q = quote('DELIVERY', [WINGS_10, { ...BREAD_STICKS, quantity: 2 }, RANCH_SIDE]);
    expect(q.lines.find((l) => l.lineId === 'r')?.extendedCents).toBe(75);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'w', quantity: 2 }]);
    // A Ranch side alone (with enough food to deliver) earns no free item at all.
    expect(quote('DELIVERY', [{ ...BREAD_STICKS, quantity: 3 }, RANCH_SIDE]).complimentary).toEqual(
      [],
    );
  });
});

describe('a per-order grant names the first line that earns it', () => {
  it('pickup with a pizza and 10 wings: the pizza’s 1 and the wings’ 2', () => {
    const q = quote('PICKUP', [XL_CHEESE, WINGS_10]);
    expect(ranch(q)?.quantity).toBe(3);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 'p', quantity: 1 },
      { lineId: 'w', quantity: 2 },
    ]);
  });

  it('two pizza lines, the first of them two pizzas: still 1, on the first pizza line', () => {
    const q = quote('PICKUP', [{ ...LARGE_CHEESE, lineId: 'a', quantity: 2 }, XL_COMBINATION]);
    expect(ranch(q)?.quantity).toBe(1);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'a', quantity: 1 }]);
  });

  it('the wings rung up before the pizza: sources follow the quote’s line order', () => {
    const q = quote('DINE_IN', [WINGS_10, BREAD_STICKS, XL_COMBINATION]);
    expect(ranch(q)?.quantity).toBe(3);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 'w', quantity: 2 },
      { lineId: 'c', quantity: 1 },
    ]);
  });

  it('a split pizza earns the order’s one on its own line', () => {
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
    expect(ranch(quote('PICKUP', [split]))?.sources).toEqual([{ lineId: 'h', quantity: 1 }]);
  });

  it('on a delivery the pizza is no source: only the wings line', () => {
    const q = quote('DELIVERY', [XL_COMBINATION, WINGS_10]);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'w', quantity: 2 }]);
    expect(quote('DELIVERY', [XL_CHEESE]).complimentary).toEqual([]);
  });
});

describe('a line that earns from two grants is one source', () => {
  it('a per-order and a per-unit grant on the same pizza line add up on that line', () => {
    const menu = cassidysMenu();
    const rule = menu.complimentary.find((r) => r.id === 'ranch');
    if (rule === undefined) throw new Error('no ranch rule');
    // One more for each Extra Large pizza, on top of the order's one.
    rule.grants.push({
      kind: 'PER_UNIT',
      selector: { itemIds: [], categoryIds: ['pizza'], sizeKeys: ['xlarge'] },
      quantity: 1,
    });
    const both = MenuDocumentSchema.parse(menu);
    const q = quote('PICKUP', [{ ...XL_CHEESE, quantity: 2 }, WINGS_10], { menu: both });
    // 1 for the order + 2 × 1 for the two Extra Large, all on line p; 2 on the wings.
    expect(ranch(q)?.quantity).toBe(5);
    expect(ranch(q)?.sources).toEqual([
      { lineId: 'p', quantity: 3 },
      { lineId: 'w', quantity: 2 },
    ]);
  });
});

describe('a declined rule', () => {
  it('has quantity 0 and no sources, and still says what was turned down', () => {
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
  });
});

describe('the sources are the count, and never money', () => {
  const carts: [FulfillmentType, object[]][] = [
    ['DELIVERY', [LARGE_CHEESE, WINGS_10]],
    ['DELIVERY', [{ ...WINGS_10, quantity: 2 }, LARGE_TWISTS, SMALL_TWISTS, WINGS_5]],
    ['DELIVERY', [XL_COMBINATION, { ...BREAD_STICKS, quantity: 2 }, RANCH_SIDE]],
    ['PICKUP', [XL_CHEESE]],
    ['PICKUP', [WINGS_10, XL_CHEESE, { ...SMALL_TWISTS, quantity: 4 }]],
    ['DINE_IN', [{ ...LARGE_CHEESE, quantity: 3 }, XL_COMBINATION, WINGS_5]],
    [
      'CATERING',
      [
        { ...WINGS_10, quantity: 5 },
        { ...LARGE_TWISTS, quantity: 2 },
      ],
    ],
    ['PICKUP', [BREAD_STICKS, RANCH_SIDE]],
  ];

  it.each(carts)('%s cart %#: quantity is the sum of its sources', (type, lines) => {
    for (const declined of [false, true]) {
      const q = quote(type, lines, { declined });
      for (const c of q.complimentary) {
        expect(c.sources, 'every free item priced now names its sources').toBeDefined();
        const sum = (c.sources ?? []).reduce((n, s) => n + s.quantity, 0);
        expect(sum).toBe(c.quantity);
        // Each source is a line of this quote, named once, in the quote's line order.
        const ids = (c.sources ?? []).map((s) => s.lineId);
        const order = q.lines.map((l) => l.lineId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toEqual(order.filter((id) => ids.includes(id)));
        if (declined) expect(c.sources).toEqual([]);
      }
      // The quote is still what the contract says a quote is.
      expect(QuoteOkSchema.parse(JSON.parse(JSON.stringify(q)))).toEqual(q);
    }
  });

  it('the money is what it was: the delivery of 2026-11-23 still totals 82.72', () => {
    const sandwich = {
      lineId: 's',
      itemId: 'sandwich_combo',
      variantId: 'regular',
      modifiers: [{ modifierId: 'side_chips' }, { modifierId: 'sw_american' }],
    };
    const q = quote('DELIVERY', [WINGS_10, sandwich, XL_COMBINATION]);
    // 1699 + 989 + 4149 = 6837; + 700 fee = 7537; tax 9.75% = 734.8575 → 735.
    expect(q.subtotalCents).toBe(6837);
    expect(q.totalCents).toBe(6837 + 700 + 735);
    expect(ranch(q)?.sources).toEqual([{ lineId: 'w', quantity: 2 }]);
  });
});

describe('the price explanation says nothing about free items (owner, 2026-11-24)', () => {
  // The explanation is on no screen; the quote the phone agent is given carries it, and the
  // owner wants free ranch named on the driver's receipt only. The count stays in
  // `complimentary`.
  const mentions = (q: QuoteOk) =>
    q.explanation.filter((l) => /free|ranch|declined/i.test(l) && !/delivery/i.test(l));

  it('an order that earns free ranch: no "Free:" line, and the last line is the total', () => {
    const q = quote('PICKUP', [LARGE_CHEESE, WINGS_10]);
    expect(ranch(q)?.quantity).toBe(3);
    expect(mentions(q)).toEqual([]);
    // 2189 + 1699 = 3888; tax 9.75% = 379.08 → 379.
    expect(q.explanation.at(-1)).toBe('Total $42.67');
  });

  it('a declined one: no "No ranch (declined)" line either; the data still says declined', () => {
    const q = quote('PICKUP', [LARGE_CHEESE, WINGS_10], { declined: true });
    expect(ranch(q)).toMatchObject({ quantity: 0, declined: true });
    expect(mentions(q)).toEqual([]);
    expect(q.explanation.at(-1)).toBe('Total $42.67');
  });

  it('a Ranch that was bought is still an ordinary line of the explanation', () => {
    const q = quote('PICKUP', [BREAD_STICKS, RANCH_SIDE]);
    expect(q.explanation.some((l) => l.endsWith('Ranch $0.75'))).toBe(true);
  });
});
