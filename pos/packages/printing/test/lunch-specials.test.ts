import { describe, expect, it } from 'vitest';
import type { Adjustment, PricedLine, QuoteOk } from '@cassidys/contracts';
import {
  kitchenSpecials,
  kitchenTicket,
  driverReceipt,
  receiptTicket,
  specialName,
  textPreview,
  type KitchenOrder,
  type KitchenTicketOptions,
  type ReceiptOrder,
} from '../src/index';

/**
 * Owner, 2026-11-14 (the lunch specials): the kitchen ticket and the receipt name the special
 * above its lines. The receipt's money rows are the hub's, shown as sent.
 */

const pizzaLine = {
  lineId: 'l1',
  quantity: 1,
  kitchen: {
    name: 'Personal Cheese Pizza',
    modifiers: [{ label: 'PEPPERONI', portion: 'WHOLE' as const, action: 'ADD' as const }],
  },
};
const saladLine = {
  lineId: 'l2',
  quantity: 1,
  kitchen: {
    name: 'Single serving salad',
    modifiers: [{ label: 'Ranch', portion: 'WHOLE' as const, action: 'ADD' as const }],
  },
};
const breadLine = { lineId: 'l9', quantity: 1, kitchen: { name: 'Garlic Bread', modifiers: [] } };

const special: Adjustment = {
  id: 'combo:lunch_pizza_salad_soda:1',
  kind: 'COMBO',
  label: 'Lunch special: Personal pizza, salad and soda',
  cents: -663,
  lineIds: ['l1', 'l2', 'l3'],
  requiresManager: false,
};

const options: KitchenTicketOptions = {
  columns: 48,
  station: 'MAKE LINE',
  sentAt: '2026-11-16T20:05:00Z',
  timeZone: 'America/Los_Angeles',
};

describe('the specials a kitchen ticket names (from the hub’s COMBO adjustments)', () => {
  it('takes the special’s name and lines; coupons and staff discounts are not specials', () => {
    const coupon: Adjustment = {
      ...special,
      id: 'coupon:other10',
      kind: 'COUPON',
      label: '10%',
      lineIds: ['l9'],
    };
    expect(kitchenSpecials([special, coupon])).toEqual([
      { name: 'Lunch special: Personal pizza, salad and soda', lineIds: ['l1', 'l2', 'l3'] },
    ]);
  });

  it('names the special without the engine’s "(incl. upgrades)": the pastrami is its own line', () => {
    expect(specialName('Lunch special: Sandwich and soda (incl. upgrades)')).toBe(
      'Lunch special: Sandwich and soda',
    );
    expect(specialName('Family Deal')).toBe('Family Deal');
  });
});

describe('the kitchen ticket with a lunch special', () => {
  const order: KitchenOrder = {
    displayNumber: 7,
    fulfillment: { type: 'PICKUP' },
    // Routed to the make line: the pizza, and a garlic bread that is not in the special.
    lines: [pizzaLine, breadLine],
    complimentary: [],
    specials: kitchenSpecials([special]),
  };

  it('prints the special’s name above its lines, once, and nothing above the other lines', () => {
    const text = textPreview(kitchenTicket(order, options)).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(at).toBeGreaterThan(0);
    expect(text[at + 1]).toBe('1x Personal Cheese Pizza');
    expect(text.filter((t) => t.startsWith('LUNCH SPECIAL'))).toHaveLength(1);
    expect(text.indexOf('1x Garlic Bread')).toBeGreaterThan(at + 1);
    const doc = kitchenTicket(order, options);
    expect(doc.lines[at]?.bold).toBe(true);
  });

  it('a station with none of the special’s lines prints no name', () => {
    const text = textPreview(kitchenTicket({ ...order, lines: [breadLine] }, options));
    expect(text).not.toContain('LUNCH SPECIAL');
  });

  it('the cold station gets its own name above the salad', () => {
    const text = textPreview(
      kitchenTicket({ ...order, lines: [saladLine] }, { ...options, station: 'COLD' }),
    ).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(text[at + 1]).toBe('1x Single serving salad');
    expect(text[at + 2]).toBe('  WHOLE: Ranch');
  });

  it('a change names the special above the lines it adds or removes', () => {
    const previous: KitchenOrder = { ...order, lines: [breadLine], specials: [] };
    const text = textPreview(kitchenTicket(order, { ...options, previous })).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(text[at + 1]).toBe('ADD 1x Personal Cheese Pizza');
    const removed = textPreview(
      kitchenTicket({ ...previous }, { ...options, previous: order }),
    ).split('\n');
    const gone = removed.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(removed[gone + 1]).toBe('REMOVE 1x Personal Cheese Pizza');
  });

  it('an order without specials prints exactly as before', () => {
    const plain: KitchenOrder = { ...order };
    delete plain.specials;
    expect(textPreview(kitchenTicket(plain, options))).toBe(
      textPreview(kitchenTicket({ ...order, specials: [] }, options)),
    );
    expect(textPreview(kitchenTicket(plain, options))).not.toContain('LUNCH');
  });

  it('a wall ticket for a later day names the special too', () => {
    const text = textPreview(
      kitchenTicket(
        { ...order, fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-17T20:00:00Z' } },
        { ...options, advance: true },
      ),
    ).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(text[at + 1]).toBe('1x Personal Cheese Pizza');
  });
});

describe('the receipt with a lunch special', () => {
  const priced = (
    lineId: string,
    name: string,
    cents: number,
    tax = 'prepared_food',
  ): PricedLine => ({
    lineId,
    itemId: lineId,
    itemName: name,
    variantId: 'regular',
    variantName: 'Regular',
    sizeKey: 'regular',
    quantity: 1,
    taxCategoryId: tax,
    components: [],
    unitCents: cents,
    extendedCents: cents,
    discountCents: 0,
    taxableCents: cents,
    toppingCount: 0,
    kitchen: { name, modifiers: [] },
  });
  // The hub's numbers for LS-PSS-001 plus a Garlic Bread (tests/pricing/fixtures/lunch-specials).
  const quote: QuoteOk = {
    ok: true,
    lines: [
      priced('l9', 'Garlic Bread', 399),
      priced('l1', 'Personal Cheese Pizza', 814),
      priced('l2', 'Single serving salad', 979),
      priced('l3', '16 oz Bottled Soda', 269, 'beverage'),
    ],
    adjustments: [special],
    fees: [],
    taxes: [
      { taxCategoryId: 'beverage', rateBps: 975, taxableCents: 183, taxCents: 18 },
      { taxCategoryId: 'prepared_food', rateBps: 975, taxableCents: 1615, taxCents: 157 },
    ],
    subtotalCents: 2461,
    discountCents: 663,
    feeCents: 0,
    taxCents: 175,
    totalCents: 1973,
    explanation: [],
    suggestions: [],
    warnings: [],
    complimentary: [],
  };
  const order: ReceiptOrder = {
    displayNumber: 7,
    fulfillment: { type: 'PICKUP' },
    fulfillmentStatus: 'ACCEPTED',
    paymentStatus: 'UNPAID',
    submittedAt: '2026-11-16T20:05:00Z',
    quote,
  };

  it('groups the special’s lines under its name, then the hub’s saving, in the order’s place', () => {
    const text = textPreview(
      receiptTicket(order, {
        columns: 48,
        storeName: "Cassidy's Pizza",
        timeZone: 'America/Los_Angeles',
      }),
    ).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(at).toBeGreaterThan(text.findIndex((t) => t.startsWith('1x Garlic Bread')));
    expect(text[at + 1]).toMatch(/^1x Personal Cheese Pizza +\$8\.14$/);
    expect(text[at + 2]).toMatch(/^1x Single serving salad +\$9\.79$/);
    expect(text[at + 3]).toMatch(/^1x 16 oz Bottled Soda +\$2\.69$/);
    expect(text[at + 4]).toMatch(/^ {2}Special saving +-\$6\.63$/);
    // Shown once: not again under the pricing details.
    expect(text.filter((t) => t.includes('-$6.63'))).toHaveLength(2);
    expect(text.find((t) => t.startsWith('Discounts'))).toMatch(/-\$6\.63$/);
    expect(text.find((t) => t.startsWith('TOTAL'))).toMatch(/\$19\.73$/);
    expect(text.filter((t) => t.startsWith('Lunch special'))).toEqual([]);
  });

  it('keeps every row inside the paper at 42 columns', () => {
    const doc = receiptTicket(order, {
      columns: 42,
      storeName: "Cassidy's Pizza",
      timeZone: 'UTC',
    });
    for (const row of doc.lines) expect(row.text.length * row.scale).toBeLessThanOrEqual(42);
    expect(textPreview(doc)).toContain('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND');
  });

  it('the driver’s receipt names the special too, then the hub’s saving', () => {
    const text = textPreview(
      driverReceipt(
        { ...order, fulfillment: { type: 'DELIVERY' } },
        { columns: 48, timeZone: 'America/Los_Angeles', sentAt: '2026-11-16T20:05:00Z' },
      ),
    ).split('\n');
    const at = text.indexOf('LUNCH SPECIAL: PERSONAL PIZZA, SALAD AND SODA');
    expect(at).toBeGreaterThan(text.findIndex((t) => t.startsWith('1x Garlic Bread')));
    expect(text[at + 1]).toMatch(/^1x Personal Cheese Pizza +\$8\.14$/);
    expect(text[at + 3]).toMatch(/^1x 16 oz Bottled Soda +\$2\.69$/);
    expect(text[at + 4]).toMatch(/^ {2}Special saving +-\$6\.63$/);
  });
});
