import { describe, expect, it } from 'vitest';
import type {
  ComplimentaryLine,
  CounterItem,
  OrderCustomer,
  PricedLine,
  QuoteOk,
} from '@cassidys/contracts';
import {
  ADD_AT_COUNTER,
  driverReceipt,
  kitchenTicket,
  receiptTicket,
  sameDriverReceipt,
  textPreview,
  validateDocument,
  type DriverReceiptOptions,
  type DriverReceiptOrder,
  type KitchenOrder,
  type TicketDocument,
} from '../src/index';

/**
 * Owner, 2026-11-24, about free ranch: "Remove from everything except the delivery receipts,
 * they should be line items under the wings or twists, just like those other items are but
 * without a price, tied to the wings and twist. If they want something else like marinara
 * instead of the Ranch, the employee will have to leave a note. Only ranch added as a side
 * should have a price."
 *
 * The order here: delivery #2, 1x Buffalo Wings 10 pc (Regular, sauced), 1x Large Garlic
 * Twists, 1x Combo Sandwich, 1x Extra Large Combination, 1x Ranch from Sides. The quote says
 * the wings line earned 2 and the twists line 2 (`sources`). Expected text worked out by hand:
 * 16.99 + 8.99 + 9.89 + 41.49 + 0.75 = 78.11; fee 7.00, taxed; tax 9.75% of 85.11 = 8.298
 * → 8.30; total 93.41. Money is right-aligned to the paper width.
 */
const priced = (
  lineId: string,
  name: string,
  cents: number,
  options: { quantity?: number; modifiers?: string[]; note?: string } = {},
): PricedLine => {
  const quantity = options.quantity ?? 1;
  return {
    lineId,
    itemId: lineId,
    itemName: name,
    variantId: 'regular',
    variantName: 'Regular',
    sizeKey: 'regular',
    quantity,
    taxCategoryId: 'prepared_food',
    components: [],
    unitCents: cents,
    extendedCents: cents * quantity,
    discountCents: 0,
    taxableCents: cents * quantity,
    toppingCount: 0,
    kitchen: {
      name,
      modifiers: (options.modifiers ?? []).map((label) => ({
        label,
        portion: 'WHOLE' as const,
        action: 'ADD' as const,
      })),
      ...(options.note === undefined ? {} : { note: options.note }),
    },
  };
};
const WINGS = priced('wings', 'Buffalo Wings, 10 pc', 1699, { modifiers: ['Regular (sauced)'] });
const TWISTS = priced('twists', 'Large Garlic Twists', 899);
const SANDWICH = priced('sandwich', 'Combo Sandwich', 989, {
  modifiers: ['American cheese', 'Chips'],
});
const PIZZA = priced('pizza', 'Extra Large Combination', 4149);
const RANCH_SIDE = priced('side', 'Ranch', 75);

const ranch = (
  quantity: number,
  sources?: { lineId: string; quantity: number }[],
  declined = false,
): ComplimentaryLine => ({
  ruleId: 'ranch',
  label: 'Ranch',
  quantity,
  declined,
  reasons: ['with the order'],
  ...(sources === undefined ? {} : { sources }),
});
const EARNED = ranch(4, [
  { lineId: 'wings', quantity: 2 },
  { lineId: 'twists', quantity: 2 },
]);

function quoteOf(lines: PricedLine[], complimentary: ComplimentaryLine[]): QuoteOk {
  const subtotal = lines.reduce((n, l) => n + l.extendedCents, 0);
  return {
    ok: true,
    menuVersionId: 'menu',
    lines,
    adjustments: [],
    fees: [{ kind: 'DELIVERY', label: 'Delivery fee', cents: 700, taxable: true }],
    taxes: [],
    subtotalCents: subtotal,
    discountCents: 0,
    feeCents: 700,
    // Only the order of the heading comment is checked to the cent (830, 9341).
    taxCents: 830,
    totalCents: subtotal + 700 + 830,
    explanation: [],
    complimentary,
    suggestions: [],
    warnings: [],
  };
}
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
const ALL = [WINGS, TWISTS, SANDWICH, PIZZA, RANCH_SIDE];
const delivery = (quote: QuoteOk): DriverReceiptOrder => ({
  displayNumber: 2,
  fulfillment: { type: 'DELIVERY' },
  paymentStatus: 'UNPAID',
  submittedAt: '2026-11-25T06:11:00Z',
  quote,
  customer,
});
/** What the hub's counter list gives for this order: the Ranch that was bought, a side. */
const COUNTER: CounterItem[] = [{ quantity: 1, name: 'Ranch' }];
/** `counter: null` is a slip built without the hub's counter list. */
const slip = (columns = 42, counter: CounterItem[] | null = COUNTER): DriverReceiptOptions => ({
  columns,
  timeZone: 'America/Los_Angeles',
  sentAt: '2026-11-25T06:12:00Z',
  promisedAt: '2026-11-25T06:54:00Z',
  payments: { payments: [], paidCents: 0, dueCents: 9341 },
  ...(counter === null ? {} : { counter }),
});
const text = (doc: TicketDocument): string[] => textPreview(doc).split('\n');
const row = (label: string, amount: string, columns: number) =>
  label.padEnd(columns - amount.length) + amount;
/** From the first item line to the end of the slip. */
const body = (doc: TicketDocument): string[] => {
  const lines = text(doc);
  return lines.slice(lines.findIndex((l) => /^\d+x /.test(l)));
};
const at = (doc: TicketDocument, value: string) => doc.lines.find((l) => l.text === value);

describe("the driver's receipt prints a free item under the line that earned it", () => {
  it.each([42, 48])('the whole slip at %i columns, no wrapped line', (columns) => {
    const doc = driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip(columns));
    const dash = '-'.repeat(columns);
    expect(text(doc)).toEqual([
      'DRIVER RECEIPT',
      'DELIVERY #2',
      'ORDERED 22:11',
      'PROMISED 22:54',
      'SENT 22:12',
      dash,
      'Dana Driverson',
      'PHONE (831) 555-0142',
      '12 Main St',
      'Watsonville, CA 95076',
      dash,
      row('1x Buffalo Wings, 10 pc', '$16.99', columns),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Large Garlic Twists', '$8.99', columns),
      '  2x Ranch',
      row('1x Combo Sandwich', '$9.89', columns),
      '  American cheese',
      '  Chips',
      row('1x Extra Large Combination', '$41.49', columns),
      row('1x Ranch', '$0.75', columns),
      dash,
      'ADD AT COUNTER',
      '1x Ranch',
      dash,
      row('Subtotal', '$78.11', columns),
      row('Delivery fee', '$7.00', columns),
      row('Tax', '$8.30', columns),
      row('TOTAL', '$93.41', columns),
      'PAYMENT: UNPAID',
      'COLLECT $93.41',
    ]);
    // One printed line per line above: nothing wrapped, nothing wider than the paper.
    expect(doc.lines).toHaveLength(31);
    for (const l of doc.lines) expect(l.text.length * l.scale).toBeLessThanOrEqual(columns);
    expect(() => {
      validateDocument(doc);
    }).not.toThrow();
  });

  it('the free line is styled as an option line: plain, indented, no price, no "(FREE)"', () => {
    const doc = driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip());
    const option = at(doc, '  Regular (sauced)');
    const free = doc.lines.filter((l) => l.text === '  2x Ranch');
    expect(free).toHaveLength(2);
    for (const l of free) {
      expect(l).toMatchObject({ bold: false, invert: false, scale: 1, align: 'left' });
      expect({ ...l, text: '' }).toEqual({ ...option, text: '' });
    }
    const out = textPreview(doc);
    expect(out).not.toContain('FREE');
    expect(out).not.toMatch(/2x Ranch.*\$/);
    // The only Ranch with a price is the one that was bought.
    expect(text(doc).filter((l) => /Ranch.*\$/.test(l))).toEqual([row('1x Ranch', '$0.75', 42)]);
  });

  it('sits under its own line: after that line’s options, before the next item', () => {
    const lines = body(driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip()));
    expect(lines.slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Large Garlic Twists', '$8.99', 42),
      '  2x Ranch',
    ]);
    // Nothing under the sandwich, the pizza or the bought Ranch.
    const under = (item: string) => {
      const start = lines.findIndex((l) => l.startsWith(item));
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((l) => !l.startsWith('  '));
      return rest.slice(0, end);
    };
    expect(under('1x Combo Sandwich')).toEqual(['  American cheese', '  Chips']);
    expect(under('1x Extra Large Combination')).toEqual([]);
    expect(under('1x Ranch')).toEqual([]);
  });

  it('two orders of 10 wings on one line print 4x Ranch (the line’s own count, from the quote)', () => {
    const two = priced('wings', 'Buffalo Wings, 10 pc', 1699, {
      quantity: 2,
      modifiers: ['Regular (sauced)'],
    });
    const doc = driverReceipt(
      delivery(quoteOf([two, PIZZA], [ranch(4, [{ lineId: 'wings', quantity: 4 }])])),
      slip(42, []),
    );
    expect(body(doc).slice(0, 4)).toEqual([
      row('2x Buffalo Wings, 10 pc', '$33.98', 42),
      '  Regular (sauced)',
      '  4x Ranch',
      row('1x Extra Large Combination', '$41.49', 42),
    ]);
  });

  it('a note on the line (“marinara instead”) prints right after the free item', () => {
    const noted = priced('wings', 'Buffalo Wings, 10 pc', 1699, {
      modifiers: ['Regular (sauced)'],
      note: 'Marinara instead of ranch',
    });
    const doc = driverReceipt(
      delivery(quoteOf([noted, PIZZA], [ranch(2, [{ lineId: 'wings', quantity: 2 }])])),
      slip(42, []),
    );
    expect(body(doc).slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      '  2x Ranch',
      '  NOTE: Marinara instead of ranch',
      row('1x Extra Large Combination', '$41.49', 42),
    ]);
  });

  it('a line with no options still gets it, directly under the item', () => {
    const doc = driverReceipt(
      delivery(quoteOf([TWISTS, PIZZA], [ranch(2, [{ lineId: 'twists', quantity: 2 }])])),
      slip(42, []),
    );
    expect(body(doc).slice(0, 3)).toEqual([
      row('1x Large Garlic Twists', '$8.99', 42),
      '  2x Ranch',
      row('1x Extra Large Combination', '$41.49', 42),
    ]);
  });

  it('two free items earned by one line each print on their own line, in the quote’s order', () => {
    const mints: ComplimentaryLine = {
      ruleId: 'mints',
      label: 'Mints',
      quantity: 1,
      declined: false,
      reasons: [],
      sources: [{ lineId: 'wings', quantity: 1 }],
    };
    const doc = driverReceipt(
      delivery(quoteOf([WINGS, PIZZA], [ranch(2, [{ lineId: 'wings', quantity: 2 }]), mints])),
      slip(42, []),
    );
    expect(body(doc).slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      '  2x Ranch',
      '  1x Mints',
      row('1x Extra Large Combination', '$41.49', 42),
    ]);
  });

  it('in a special, the free item stays with its line, above the special’s saving', () => {
    const quote: QuoteOk = {
      ...quoteOf([WINGS, PIZZA], [ranch(2, [{ lineId: 'wings', quantity: 2 }])]),
      adjustments: [
        {
          id: 'combo:game_night:1',
          kind: 'COMBO',
          label: 'Game night',
          cents: -500,
          lineIds: ['wings', 'pizza'],
          requiresManager: false,
        },
      ],
      discountCents: 500,
    };
    const lines = body(driverReceipt(delivery(quote), slip(42, [])));
    // The special's heading is the line above the first item.
    expect(lines.slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Extra Large Combination', '$41.49', 42),
      row('  Special saving', '-$5.00', 42),
    ]);
  });
});

describe('free items are no longer in the ADD AT COUNTER block', () => {
  it('the block lists what the counter adds (the bought Ranch) and no free item', () => {
    const lines = text(driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip()));
    const start = lines.indexOf(ADD_AT_COUNTER);
    expect(lines.slice(start, start + 3)).toEqual([ADD_AT_COUNTER, '1x Ranch', '-'.repeat(42)]);
    expect(lines.filter((l) => l === ADD_AT_COUNTER)).toHaveLength(1);
  });

  it('with nothing else for the counter, the block is not printed at all', () => {
    const doc = driverReceipt(delivery(quoteOf([WINGS, TWISTS, PIZZA], [EARNED])), slip(42, []));
    const out = textPreview(doc);
    expect(out).not.toContain(ADD_AT_COUNTER);
    expect(out).not.toContain('FREE');
    // The ranch is still on the slip, under its lines; one rule between the items and totals.
    const lines = body(doc);
    expect(lines.filter((l) => l === '  2x Ranch')).toHaveLength(2);
    expect(lines.slice(5, 8)).toEqual([
      row('1x Extra Large Combination', '$41.49', 42),
      '-'.repeat(42),
      row('Subtotal', '$67.47', 42),
    ]);
  });

  it('a free entry in the counter list (an older hub’s answer) is not printed again', () => {
    const doc = driverReceipt(
      delivery(quoteOf(ALL, [EARNED])),
      slip(42, [...COUNTER, { quantity: 4, name: 'Ranch', free: true }]),
    );
    expect(text(doc)).toEqual(text(driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip())));
  });

  it('when the hub gave no counter list, the free item is still under its line', () => {
    const doc = driverReceipt(delivery(quoteOf(ALL, [EARNED])), slip(42, null));
    const out = textPreview(doc);
    expect(out).not.toContain(ADD_AT_COUNTER);
    expect(out).not.toContain('FREE');
    expect(body(doc).slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      '  2x Ranch',
      row('1x Large Garlic Twists', '$8.99', 42),
      '  2x Ranch',
    ]);
  });

  it('a declined free item prints nowhere on the slip', () => {
    const doc = driverReceipt(
      delivery(quoteOf([WINGS, PIZZA], [ranch(0, [], true)])),
      slip(42, []),
    );
    expect(textPreview(doc)).not.toMatch(/Ranch|FREE/);
    expect(textPreview(doc)).not.toContain(ADD_AT_COUNTER);
  });

  it('a pizza-only delivery earns none and prints none', () => {
    const doc = driverReceipt(delivery(quoteOf([PIZZA], [])), slip(42, []));
    expect(body(doc)[1]).toBe('-'.repeat(42));
    expect(textPreview(doc)).not.toMatch(/Ranch|FREE/);
  });
});

describe('a quote stored before 2026-11-24 has no sources: it prints as it did', () => {
  const OLD = ranch(4);

  it('in the ADD AT COUNTER block, after the counter’s items, bold, marked (FREE)', () => {
    const doc = driverReceipt(delivery(quoteOf(ALL, [OLD])), slip());
    const lines = text(doc);
    const start = lines.indexOf(ADD_AT_COUNTER);
    expect(lines.slice(start, start + 4)).toEqual([
      ADD_AT_COUNTER,
      '1x Ranch',
      '4x Ranch (FREE)',
      '-'.repeat(42),
    ]);
    expect(at(doc, '4x Ranch (FREE)')).toMatchObject({ bold: true, invert: false, scale: 1 });
    // Not under any line.
    expect(lines).not.toContain('  2x Ranch');
    expect(lines).not.toContain('  4x Ranch');
  });

  it('alone in the block when the counter adds nothing else: the reprint loses nothing', () => {
    const doc = driverReceipt(delivery(quoteOf([WINGS, TWISTS, PIZZA], [OLD])), slip(42, []));
    const lines = text(doc);
    const start = lines.indexOf(ADD_AT_COUNTER);
    expect(start).toBeGreaterThan(0);
    expect(lines.slice(start - 1, start + 3)).toEqual([
      '-'.repeat(42),
      ADD_AT_COUNTER,
      '4x Ranch (FREE)',
      '-'.repeat(42),
    ]);
  });

  it('with no counter list, on its own line after the items, as before', () => {
    const lines = body(
      driverReceipt(delivery(quoteOf([WINGS, PIZZA], [ranch(2)])), slip(42, null)),
    );
    expect(lines.slice(0, 5)).toEqual([
      row('1x Buffalo Wings, 10 pc', '$16.99', 42),
      '  Regular (sauced)',
      row('1x Extra Large Combination', '$41.49', 42),
      '2x Ranch (FREE)',
      '-'.repeat(42),
    ]);
  });

  it('a declined one prints nothing, as before', () => {
    const doc = driverReceipt(
      delivery(quoteOf([WINGS, PIZZA], [{ ...ranch(0), declined: true }])),
      slip(42, []),
    );
    expect(textPreview(doc)).not.toMatch(/Ranch|FREE/);
  });
});

describe('sources that cannot be placed never lose the free item', () => {
  // The engine never gives these; a slip must still say what to hand over.
  const cases: [string, ComplimentaryLine][] = [
    ['a source naming no line of the order', ranch(2, [{ lineId: 'gone', quantity: 2 }])],
    [
      'one good source and one naming no line',
      ranch(4, [
        { lineId: 'wings', quantity: 2 },
        { lineId: 'gone', quantity: 2 },
      ]),
    ],
    ['sources that add up to less than the count', ranch(4, [{ lineId: 'wings', quantity: 2 }])],
    ['sources that add up to more than the count', ranch(2, [{ lineId: 'wings', quantity: 4 }])],
    ['an empty list with a count', ranch(2, [])],
  ];
  it.each(cases)('%s: the whole count prints the old way, once', (_name, free) => {
    const doc = driverReceipt(delivery(quoteOf([WINGS, PIZZA], [free])), slip(42, []));
    const lines = text(doc);
    const marked = `${String(free.quantity)}x Ranch (FREE)`;
    expect(lines.filter((l) => l.includes('Ranch'))).toEqual([marked]);
    expect(lines[lines.indexOf(marked) - 1]).toBe(ADD_AT_COUNTER);
  });

  it('a count that is not a whole number is refused, as before', () => {
    for (const free of [ranch(1.5), ranch(1.5, [{ lineId: 'wings', quantity: 1.5 }])])
      expect(() => driverReceipt(delivery(quoteOf([WINGS, PIZZA], [free])), slip(42, []))).toThrow(
        'Invalid complimentary quantity',
      );
  });
});

describe('banners and comparing slips behave as before', () => {
  const order = delivery(quoteOf(ALL, [EARNED]));

  it('a CHANGED slip is the same slip under its banner', () => {
    const first = text(driverReceipt(order, slip()));
    const changed = text(driverReceipt(order, { ...slip(), banner: 'CHANGED' }));
    expect(changed).toEqual(['*** CHANGED: USE THIS ONE ***', ...first]);
  });

  it('a CANCELLED or NOT_DELIVERY slip names no item, so no free item either', () => {
    for (const banner of ['CANCELLED', 'NOT_DELIVERY'] as const) {
      const out = textPreview(driverReceipt(order, { ...slip(), banner }));
      expect(out).toContain('Throw away the earlier driver receipt');
      expect(out).not.toMatch(/Ranch|Wings|\$/);
    }
  });

  it('a slip differs when the free items under a line differ, and only then', () => {
    const first = driverReceipt(order, slip());
    expect(sameDriverReceipt(first, driverReceipt(order, { ...slip(), banner: 'CHANGED' }))).toBe(
      true,
    );
    const moved = ranch(4, [
      { lineId: 'wings', quantity: 1 },
      { lineId: 'twists', quantity: 3 },
    ]);
    expect(sameDriverReceipt(first, driverReceipt(delivery(quoteOf(ALL, [moved])), slip()))).toBe(
      false,
    );
    const none = driverReceipt(delivery(quoteOf(ALL, [])), slip());
    expect(sameDriverReceipt(first, none)).toBe(false);
  });

  it('does not change the order it is given', () => {
    const input = delivery(quoteOf(ALL, [EARNED]));
    const before = structuredClone(input);
    driverReceipt(input, slip());
    expect(input).toEqual(before);
  });
});

describe('no other paper shows a free item (owner, 2026-11-24)', () => {
  const receipt = (type: 'PICKUP' | 'DINE_IN' | 'DELIVERY' | 'CATERING', free: ComplimentaryLine) =>
    receiptTicket(
      {
        displayNumber: 2,
        fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
        fulfillmentStatus: 'IN_PRODUCTION',
        paymentStatus: 'UNPAID',
        submittedAt: '2026-11-25T06:11:00Z',
        quote: quoteOf(ALL, [free]),
      },
      { columns: 42, storeName: "Cassidy's Pizza", timeZone: 'America/Los_Angeles' },
    );
  const PICKED_UP = ranch(5, [
    { lineId: 'wings', quantity: 2 },
    { lineId: 'twists', quantity: 2 },
    { lineId: 'pizza', quantity: 1 },
  ]);

  it.each(['PICKUP', 'DINE_IN', 'DELIVERY', 'CATERING'] as const)(
    'the customer receipt of a %s order: only the Ranch that was bought',
    (type) => {
      for (const free of [PICKED_UP, EARNED, ranch(5), ranch(0, [], true)]) {
        const lines = text(receipt(type, free));
        expect(lines.filter((l) => /ranch/i.test(l))).toEqual([row('1x Ranch', '$0.75', 42)]);
        expect(lines.join('\n')).not.toContain('FREE');
        // The lines and their options are all there, then the pricing details.
        const start = lines.indexOf(row('1x Buffalo Wings, 10 pc', '$16.99', 42));
        expect(lines.slice(start, start + 9)).toEqual([
          row('1x Buffalo Wings, 10 pc', '$16.99', 42),
          '  Regular (sauced)',
          row('1x Large Garlic Twists', '$8.99', 42),
          row('1x Combo Sandwich', '$9.89', 42),
          '  American cheese',
          '  Chips',
          row('1x Extra Large Combination', '$41.49', 42),
          row('1x Ranch', '$0.75', 42),
          'PRICING DETAILS',
        ]);
      }
    },
  );

  const kitchen = (
    type: KitchenOrder['fulfillment']['type'],
    complimentary: KitchenOrder['complimentary'],
  ): KitchenOrder => ({
    displayNumber: 2,
    fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
    lines: [WINGS, TWISTS].map(({ lineId, quantity, kitchen: k }) => ({
      lineId,
      quantity,
      kitchen: k,
    })),
    complimentary,
  });
  const FREE = [{ ruleId: 'ranch', label: 'Ranch', quantity: 4, declined: false }];
  const station = {
    columns: 42,
    station: 'Appetizers',
    sentAt: '2026-11-25T06:12:00Z',
    timeZone: 'America/Los_Angeles',
  };

  it.each(['PICKUP', 'DINE_IN', 'DELIVERY', 'CATERING'] as const)(
    'the kitchen ticket of a %s order prints the food and no free item',
    (type) => {
      const lines = text(kitchenTicket(kitchen(type, FREE), station));
      expect(lines.slice(-3)).toEqual([
        '1x Buffalo Wings, 10 pc',
        '  Regular (sauced)',
        '1x Large Garlic Twists',
      ]);
      expect(lines.join('\n')).not.toMatch(/Ranch|FREE/);
      // The same paper as an order that earns nothing.
      expect(lines).toEqual(text(kitchenTicket(kitchen(type, []), station)));
    },
  );

  it('a changed ticket says nothing about free items coming or going', () => {
    const more = kitchenTicket(kitchen('PICKUP', FREE), {
      ...station,
      previous: {
        ...kitchen('PICKUP', []),
        lines: kitchen('PICKUP', []).lines.slice(0, 1),
      },
    });
    const head = ['*** MODIFIED ***', 'PICKUP #2', 'Appetizers', 'SENT 22:12'];
    expect(text(more)).toEqual([...head, 'ADD 1x Large Garlic Twists']);
    // The free items went away and the food did not change: nothing to tell the cooks.
    const fewer = kitchenTicket(kitchen('PICKUP', []), {
      ...station,
      previous: kitchen('PICKUP', FREE),
    });
    expect(text(fewer)).toEqual(head);
    // A cancelled ticket and a reprint neither.
    for (const extra of [{ cancelled: true }, { reprintReason: 'Paper jam' }])
      expect(
        textPreview(kitchenTicket(kitchen('PICKUP', FREE), { ...station, ...extra })),
      ).not.toMatch(/Ranch|FREE/);
  });

  it('the wall ticket of an order taken ahead prints no free item', () => {
    const doc = kitchenTicket(
      {
        ...kitchen('PICKUP', FREE),
        displayNumber: null,
        fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-28T02:00:00Z' },
      },
      { ...station, advance: true },
    );
    expect(textPreview(doc)).toContain('1x Buffalo Wings, 10 pc');
    expect(textPreview(doc)).not.toMatch(/Ranch|FREE/);
  });
});
