import { describe, expect, it } from 'vitest';
import type { OrderCustomer, PricedLine, QuoteOk } from '@cassidys/contracts';
import {
  driverReceipt,
  kitchenTicket,
  receiptTicket,
  textPreview,
  type KitchenOrder,
  type KitchenTicketOptions,
  type TicketDocument,
} from '../src/index';

/**
 * V-4, the owner's order of 2026-11-23 (POSBANK A11, 42 columns): delivery #2, 1x Buffalo
 * Wings 10 pc (Regular, sauced), 1x Combo Sandwich (Swiss cheese, side green salad, ranch, no
 * lettuce, no tomato), 1x Extra Large Combination. Observations 9, 12 and 13. Expected text
 * worked out by hand from the card and docs/specifications/RECIPE_PORTIONS.md.
 */
type Line = KitchenOrder['lines'][number];
const WINGS: Line = {
  lineId: 'wings',
  quantity: 1,
  kitchen: {
    name: 'Buffalo Wings, 10 pc',
    modifiers: [{ label: 'Regular (sauced)', portion: 'WHOLE', action: 'ADD' }],
  },
};
const SANDWICH_MODIFIERS: Line['kitchen']['modifiers'] = [
  { label: 'Swiss cheese', portion: 'WHOLE', action: 'ADD' },
  { label: 'Side green salad', portion: 'WHOLE', action: 'ADD' },
  { label: 'Ranch', portion: 'WHOLE', action: 'ADD' },
  { label: 'NO LETTUCE', portion: 'WHOLE', action: 'REMOVE' },
  { label: 'NO TOMATO', portion: 'WHOLE', action: 'REMOVE' },
];
const SANDWICH: Line = {
  lineId: 'sandwich',
  quantity: 1,
  kitchen: { name: 'Combo Sandwich', modifiers: SANDWICH_MODIFIERS },
};
/**
 * What the hub attaches for the Combo Sandwich from the owner's file (Combo Sandwich rows:
 * Turkey 1.5, Pork Roll 1.5, Salami 1, Mayo 1, Mustard 1, American 1, Bread 1, Tomato 1,
 * Iceberg Lettuce 1.15, Pickle 1, Chips 1): American and Chips are the cashier's picks (Swiss
 * and a salad were picked), lettuce and tomato were taken off.
 */
const SANDWICH_WITH_AMOUNTS: Line = {
  ...SANDWICH,
  amounts: {
    recipe: [
      { portion: 'WHOLE', label: 'Turkey', milliOunces: 1500 },
      { portion: 'WHOLE', label: 'Ham', milliOunces: 1500 },
      { portion: 'WHOLE', label: 'Salami', milliOunces: 1000 },
      { portion: 'WHOLE', label: 'Mayo', milliOunces: 1000 },
      { portion: 'WHOLE', label: 'Mustard', milliOunces: 1000 },
      { portion: 'WHOLE', label: 'Bread', milliOunces: 1000 },
      { portion: 'WHOLE', label: 'Pickle', milliOunces: 1000 },
    ],
    modifiers: [null, null, null, null, null],
  },
};
const PIZZA: Line = {
  lineId: 'pizza',
  quantity: 1,
  kitchen: { name: 'Extra Large Combination', modifiers: [] },
  amounts: {
    recipe: [
      { portion: 'WHOLE', label: 'Cheese', milliOunces: 15000 },
      { portion: 'WHOLE', label: 'Pepperoni', milliOunces: 1750 },
      { portion: 'WHOLE', label: 'Sausage', milliOunces: 3000 },
    ],
    modifiers: [],
  },
};
const appetizers = (lines: Line[]): KitchenOrder => ({
  displayNumber: 2,
  fulfillment: { type: 'DELIVERY' },
  lines,
  complimentary: [],
});
// 2026-11-23 22:12 and 22:54 in Watsonville (PST, UTC-8).
const options = (columns = 42, station = 'Appetizers'): KitchenTicketOptions => ({
  columns,
  station,
  sentAt: '2026-11-24T06:12:00Z',
  promisedAt: '2026-11-24T06:54:00Z',
  timeZone: 'America/Los_Angeles',
});
const text = (doc: TicketDocument): string[] => textPreview(doc).split('\n');
const fits = (doc: TicketDocument, columns: number) => {
  for (const l of doc.lines) expect(l.text.length * l.scale).toBeLessThanOrEqual(columns);
};
const HEAD = ['DELIVERY #2', 'Appetizers', 'SENT 22:12', 'PROMISED 22:54'];

describe('V-4 A (obs. 9): no WHOLE in front of an option of an item that is not split', () => {
  it.each([42, 48])("tonight's Appetizers ticket without recipe data, %i columns", (columns) => {
    const doc = kitchenTicket(appetizers([WINGS, SANDWICH]), options(columns));
    expect(text(doc)).toEqual([
      ...HEAD,
      '1x Buffalo Wings, 10 pc',
      '  Regular (sauced)',
      '1x Combo Sandwich',
      '  Swiss cheese',
      '  Side green salad',
      '  Ranch',
      '  NO LETTUCE',
      '  NO TOMATO',
    ]);
    // A removal keeps its emphasis; the other options are plain.
    for (const removed of ['  NO LETTUCE', '  NO TOMATO'])
      expect(doc.lines.find((l) => l.text === removed)).toMatchObject({ bold: true, invert: true });
    expect(doc.lines.find((l) => l.text === '  Ranch')).toMatchObject({
      bold: false,
      invert: false,
    });
    fits(doc, columns);
  });

  it('a pizza with halves keeps every portion word, WHOLE too, as before', () => {
    const half: Line = {
      lineId: 'p',
      quantity: 1,
      kitchen: {
        name: 'LG 1/2 COMBO / 1/2 CHEESE',
        modifiers: [
          { label: 'XTRA CHZ', portion: 'WHOLE', action: 'ADD' },
          { label: 'NO ONION', portion: 'LEFT', action: 'REMOVE' },
          { label: 'PEPPERONI', portion: 'RIGHT', action: 'ADD' },
        ],
      },
    };
    expect(text(kitchenTicket(appetizers([half]), options())).slice(4)).toEqual([
      '1x LG 1/2 COMBO / 1/2 CHEESE',
      '  WHOLE: XTRA CHZ',
      '  LEFT: NO ONION',
      '  RIGHT: PEPPERONI',
    ]);
  });

  it('the wall ticket of an advance order has no WHOLE on an unsplit item either', () => {
    const doc = kitchenTicket(
      {
        ...appetizers([SANDWICH]),
        displayNumber: null,
        fulfillment: { type: 'DELIVERY', scheduledAt: '2026-11-25T02:00:00Z' },
      },
      { ...options(), advance: true },
    );
    const lines = text(doc);
    const at = lines.indexOf('1x Combo Sandwich');
    expect(lines.slice(at, at + 6)).toEqual([
      '1x Combo Sandwich',
      '  Swiss cheese',
      '  Side green salad',
      '  Ranch',
      '  NO LETTUCE',
      '  NO TOMATO',
    ]);
    expect(textPreview(doc)).not.toContain('WHOLE');
  });

  const priced = (
    lineId: string,
    name: string,
    cents: number,
    modifiers: PricedLine['kitchen']['modifiers'],
  ): PricedLine => ({
    lineId,
    itemId: lineId,
    itemName: name,
    variantId: 'regular',
    variantName: 'Regular',
    sizeKey: 'regular',
    quantity: 1,
    taxCategoryId: 'prepared_food',
    components: [],
    unitCents: cents,
    extendedCents: cents,
    discountCents: 0,
    taxableCents: cents,
    toppingCount: 0,
    kitchen: { name, modifiers },
  });
  const quote: QuoteOk = {
    ok: true,
    menuVersionId: 'menu',
    lines: [
      priced('wings_10', 'Buffalo Wings, 10 pc', 1699, WINGS.kitchen.modifiers),
      priced('sandwich_combo', 'Combo Sandwich', 989, SANDWICH_MODIFIERS),
      priced('pizza_half', 'LG 1/2 COMBO / 1/2 CHEESE', 2199, [
        { label: 'XTRA CHZ', portion: 'WHOLE', action: 'ADD' },
        { label: 'PEPPERONI', portion: 'RIGHT', action: 'ADD' },
      ]),
    ],
    adjustments: [],
    fees: [],
    taxes: [],
    subtotalCents: 4887,
    discountCents: 0,
    feeCents: 0,
    taxCents: 0,
    totalCents: 4887,
    explanation: [],
    complimentary: [],
    suggestions: [],
    warnings: [],
  };
  const customer: OrderCustomer = {
    customerId: '00000000-0000-4000-8000-000000000001',
    customerVersion: 1,
    name: 'Dana Driverson',
    phone: {
      id: '00000000-0000-4000-8000-000000000002',
      label: '',
      number: '+18315550142',
      primary: true,
    },
    address: {
      id: '00000000-0000-4000-8000-000000000003',
      label: '',
      line1: '12 Main St',
      line2: '',
      city: 'Watsonville',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
      instructions: '',
      primary: true,
    },
    flags: [],
  };
  /** The option lines under one item: from its line to the next item line. */
  const under = (lines: string[], item: string): string[] => {
    const at = lines.findIndex((l) => l.startsWith(item));
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => !l.startsWith('  '));
    return end === -1 ? rest : rest.slice(0, end);
  };
  const expectOptions = (lines: string[]) => {
    expect(under(lines, '1x Buffalo Wings')).toEqual(['  Regular (sauced)']);
    expect(under(lines, '1x Combo Sandwich')).toEqual([
      '  Swiss cheese',
      '  Side green salad',
      '  Ranch',
      '  NO LETTUCE',
      '  NO TOMATO',
    ]);
    expect(under(lines, '1x LG 1/2 COMBO')).toEqual(['  WHOLE: XTRA CHZ', '  RIGHT: PEPPERONI']);
  };

  it.each([42, 48])("the driver's receipt, %i columns", (columns) => {
    const doc = driverReceipt(
      {
        displayNumber: 2,
        fulfillment: { type: 'DELIVERY' },
        paymentStatus: 'UNPAID',
        submittedAt: '2026-11-24T06:11:00Z',
        quote,
        customer,
      },
      {
        columns,
        timeZone: 'America/Los_Angeles',
        sentAt: '2026-11-24T06:12:00Z',
        payments: { payments: [], paidCents: 0, dueCents: 4887 },
      },
    );
    expectOptions(text(doc));
    fits(doc, columns);
  });

  it.each([42, 48])("the customer's receipt, %i columns", (columns) => {
    const doc = receiptTicket(
      {
        displayNumber: 2,
        fulfillment: { type: 'DELIVERY' },
        fulfillmentStatus: 'IN_PRODUCTION',
        paymentStatus: 'UNPAID',
        submittedAt: '2026-11-24T06:11:00Z',
        quote,
      },
      { columns, storeName: "Cassidy's Pizza", timeZone: 'America/Los_Angeles' },
    );
    expectOptions(text(doc));
    fits(doc, columns);
  });
});

describe('V-4 B (obs. 12): recipe amounts on items that are not pizzas', () => {
  const APPETIZERS_NOW = [
    ...HEAD,
    '1x Buffalo Wings, 10 pc',
    '  Regular (sauced)',
    '1x Combo Sandwich',
    '    1.50 TURKEY',
    '    1.50 HAM',
    '    1.00 SALAMI',
    '    1.00 MAYO',
    '    1.00 MUSTARD',
    '    1.00 BREAD',
    '    1.00 PICKLE',
    '         SWISS CHEESE',
    '         SIDE GREEN SALAD',
    '         RANCH',
    '         NO LETTUCE',
    '         NO TOMATO',
  ];

  it.each([42, 48])(
    "tonight's Appetizers ticket with the owner's recipes, %i columns",
    (columns) => {
      const doc = kitchenTicket(appetizers([WINGS, SANDWICH_WITH_AMOUNTS]), options(columns));
      expect(text(doc)).toEqual(APPETIZERS_NOW);
      for (const removed of ['         NO LETTUCE', '         NO TOMATO'])
        expect(doc.lines.find((l) => l.text === removed)).toMatchObject({
          bold: true,
          invert: true,
        });
      expect(doc.lines.find((l) => l.text === '         RANCH')).toMatchObject({
        bold: false,
        invert: false,
      });
      expect(textPreview(doc)).not.toContain('LETTUCE  ');
      fits(doc, columns);
    },
  );

  it('a pick with an amount prints it on the pick; an add with none prints a blank column', () => {
    const line: Line = {
      lineId: 's',
      quantity: 1,
      kitchen: {
        name: 'Turkey Sandwich',
        modifiers: [
          { label: 'American cheese', portion: 'WHOLE', action: 'ADD' },
          { label: 'Chips', portion: 'WHOLE', action: 'ADD' },
          { label: 'ADD PEPPERONI', portion: 'WHOLE', action: 'ADD' },
        ],
      },
      amounts: {
        recipe: [{ portion: 'WHOLE', label: 'Turkey', milliOunces: 4000 }],
        modifiers: [1000, 1000, null],
      },
    };
    expect(text(kitchenTicket(appetizers([line]), options())).slice(4)).toEqual([
      '1x Turkey Sandwich',
      '    4.00 TURKEY',
      '    1.00 AMERICAN CHEESE',
      '    1.00 CHIPS',
      '         ADD PEPPERONI',
    ]);
  });

  it('2x of an item prints the recipe for one, as a pizza does', () => {
    const two = { ...SANDWICH_WITH_AMOUNTS, quantity: 2 };
    const twoPizzas = { ...PIZZA, quantity: 2 };
    const lines = text(kitchenTicket(appetizers([two, twoPizzas]), options()));
    expect(lines).toContain('2x Combo Sandwich');
    expect(lines).toContain('    1.50 TURKEY');
    expect(lines).toContain('2x Extra Large Combination');
    expect(lines).toContain('   15.00 CHEESE');
  });

  it('bread sticks and garlic twists leave the dough off, as the pizza tag does', () => {
    const sticks: Line = {
      lineId: 'b',
      quantity: 1,
      kitchen: { name: 'Bread Sticks', modifiers: [] },
      amounts: {
        recipe: [
          { portion: 'WHOLE', label: 'Dough', milliOunces: 16000 },
          { portion: 'WHOLE', label: 'Cheese', milliOunces: 5000 },
          { portion: 'WHOLE', label: 'Garlic Spread', milliOunces: 4000 },
        ],
        modifiers: [],
      },
    };
    expect(text(kitchenTicket(appetizers([sticks]), options())).slice(4)).toEqual([
      '1x Bread Sticks',
      '    5.00 CHEESE',
      '    4.00 GARLIC SPREAD',
    ]);
  });

  it('a long ingredient name never passes 42 columns', () => {
    const long: Line = {
      lineId: 'l',
      quantity: 1,
      kitchen: {
        name: 'Combo Sandwich',
        modifiers: [
          {
            label: 'NO VERY LONG INGREDIENT NAME THAT IS WIDER THAN THE PAPER',
            portion: 'WHOLE',
            action: 'REMOVE',
          },
        ],
      },
      amounts: {
        recipe: [
          {
            portion: 'WHOLE',
            label: 'Very long ingredient name that is wider than the paper',
            milliOunces: 1000,
          },
        ],
        modifiers: [null],
      },
    };
    for (const columns of [42, 48]) {
      const doc = kitchenTicket(appetizers([long]), options(columns));
      fits(doc, columns);
      expect(textPreview(doc)).not.toContain('WHOLE');
    }
  });
});

describe('V-4 C (obs. 13): a kitchen ticket carries no price and no total', () => {
  // The priced lines as the hub has them, money and all: only lineId, quantity and kitchen
  // (with amounts) may reach the ticket.
  const withMoney = (line: Line, cents: number) => ({
    ...line,
    itemName: line.kitchen.name,
    unitCents: cents,
    extendedCents: cents,
    taxableCents: cents,
    discountCents: 0,
    components: [
      { kind: 'BASE', label: `${line.kitchen.name} $${(cents / 100).toFixed(2)}`, cents },
    ],
  });
  const lines = [
    withMoney(WINGS, 1699),
    withMoney(SANDWICH_WITH_AMOUNTS, 989),
    withMoney(PIZZA, 3409),
  ] as Line[];
  // As money and as raw cents: neither may print.
  const MONEY = ['16.99', '9.89', '34.09', '60.97', '1699', '989', '3409', '6097', '$'];
  const WORDS = /\b(subtotal|tax|total|tip|balance|collect|paid|unpaid|due|change|cash|credit)\b/i;
  const ITEMS = ['Buffalo Wings, 10 pc', 'Combo Sandwich', 'Extra Large Combination'];
  const order = (type: KitchenOrder['fulfillment']['type']): KitchenOrder => ({
    displayNumber: 2,
    fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
    lines,
    complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 2, declined: false }],
    specials: [{ name: 'Lunch special: Sandwich and soda', lineIds: ['sandwich'] }],
  });
  const check = (doc: TicketDocument) => {
    const out = textPreview(doc);
    for (const money of MONEY) expect(out).not.toContain(money);
    expect(out).not.toMatch(WORDS);
    // Owner, 2026-11-24: the order's free ranch is not on a kitchen ticket either.
    expect(out).not.toContain('FREE');
    // Each item line is its count and its name, nothing after it.
    for (const l of out.split('\n')) {
      const item = /^(?:ADD |REMOVE )?\d+x (.*)$/.exec(l);
      if (item) expect(ITEMS).toContain(item[1]);
    }
  };

  it.each(['PICKUP', 'DELIVERY', 'DINE_IN', 'CATERING'] as const)('%s', (type) => {
    for (const columns of [42, 48]) {
      check(kitchenTicket(order(type), options(columns)));
      check(kitchenTicket(order(type), { ...options(columns), reprintReason: 'Paper jam' }));
      check(
        kitchenTicket(order(type), {
          ...options(columns),
          previous: { ...order(type), lines: [withMoney(WINGS, 1699)] },
        }),
      );
      check(kitchenTicket(order(type), { ...options(columns), cancelled: true }));
      check(
        kitchenTicket(
          {
            ...order(type),
            displayNumber: null,
            fulfillment: { type, scheduledAt: '2026-11-25T02:00:00Z' },
          },
          { ...options(columns), advance: true },
        ),
      );
    }
  });
});
