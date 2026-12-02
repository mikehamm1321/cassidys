import { describe, expect, it } from 'vitest';
import type { OrderCustomer, QuoteOk } from '@cassidys/contracts';
import {
  driverReceipt,
  encodeTicket,
  sameDriverReceipt,
  textPreview,
  validateDocument,
  type DriverReceiptOptions,
  type DriverReceiptOrder,
  type TicketDocument,
} from '../src/index';

/**
 * Owner 2026-11-14: "the delivery drivers receipts should have all the items ordered, the
 * customer info/address, total amount, cash/credit, and notes." Expected text worked out by
 * hand from the card (wave20 w67): money right-aligned to the printer width, address and the
 * amount to collect in double size.
 */
const quote: QuoteOk = {
  ok: true,
  lines: [
    {
      lineId: 'pizza',
      itemId: 'pizza_cheese',
      itemName: 'Cheese Pizza',
      variantId: 'large',
      variantName: 'Large',
      sizeKey: 'large',
      quantity: 1,
      taxCategoryId: 'prepared_food',
      components: [],
      unitCents: 2099,
      extendedCents: 2099,
      discountCents: 0,
      taxableCents: 2099,
      toppingCount: 1,
      kitchen: {
        name: 'LG PEPPERONI',
        modifiers: [{ portion: 'LEFT', action: 'ADD', label: 'MUSHROOM' }],
        note: 'Well done',
      },
    },
    {
      lineId: 'coke',
      itemId: 'soda_2l',
      itemName: 'Coke',
      variantId: 'two_liter',
      variantName: '2 Liter',
      sizeKey: 'two_liter',
      quantity: 1,
      taxCategoryId: 'beverage',
      components: [],
      unitCents: 399,
      extendedCents: 399,
      discountCents: 0,
      taxableCents: 399,
      toppingCount: 0,
      kitchen: { name: '2L COKE', modifiers: [] },
    },
  ],
  adjustments: [],
  fees: [{ kind: 'DELIVERY', label: 'Delivery', cents: 700, taxable: false }],
  taxes: [{ taxCategoryId: 'prepared_food', rateBps: 975, taxableCents: 2498, taxCents: 244 }],
  subtotalCents: 2498,
  discountCents: 0,
  feeCents: 700,
  taxCents: 244,
  totalCents: 3442,
  explanation: [],
  suggestions: [],
  warnings: [],
  complimentary: [],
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
    line2: 'Apt 4',
    city: 'Watsonville',
    region: 'CA',
    postalCode: '95076',
    country: 'US',
    instructions: 'Gate code 1234',
    primary: true,
  },
  flags: [],
};
const order: DriverReceiptOrder = {
  displayNumber: 142,
  fulfillment: { type: 'DELIVERY', note: 'Call on arrival' },
  paymentStatus: 'UNPAID',
  submittedAt: '2026-11-08T02:05:00Z',
  quote,
  customer,
};
const options: DriverReceiptOptions = {
  columns: 48,
  timeZone: 'America/Los_Angeles',
  sentAt: '2026-11-08T02:06:00Z',
  promisedAt: '2026-11-08T02:45:00Z',
  payments: { payments: [], paidCents: 0, dueCents: 3442 },
};
const row = (label: string, amount: string, columns = 48) =>
  label.padEnd(columns - amount.length) + amount;
const dash = '-'.repeat(48);
const line = (doc: TicketDocument, text: string) => doc.lines.find((l) => l.text === text);

describe("driver's receipt", () => {
  it('prints the order, the customer, the total and what to collect', () => {
    const doc = driverReceipt(order, options);
    expect(textPreview(doc).split('\n')).toEqual([
      'DRIVER RECEIPT',
      'DELIVERY #142',
      'ORDERED 18:05',
      'PROMISED 18:45',
      'SENT 18:06',
      dash,
      'Dana Driverson',
      'PHONE (831) 555-0142',
      '12 Main St',
      'Apt 4',
      'Watsonville, CA 95076',
      'DELIVERY NOTES: Gate code 1234',
      dash,
      row('1x LG PEPPERONI', '$20.99'),
      '  LEFT: MUSHROOM',
      '  NOTE: Well done',
      row('1x 2L COKE', '$3.99'),
      dash,
      row('Subtotal', '$24.98'),
      row('Delivery', '$7.00'),
      row('Tax', '$2.44'),
      row('TOTAL', '$34.42'),
      'PAYMENT: UNPAID',
      'COLLECT $34.42',
      'ORDER NOTE: Call on arrival',
    ]);
    // Large type: the order number, the address and the amount to collect.
    for (const big of ['DELIVERY #142', '12 Main St', 'Apt 4', 'Watsonville, CA 95076'])
      expect(line(doc, big)?.scale).toBe(2);
    expect(line(doc, 'COLLECT $34.42')).toMatchObject({ scale: 2, bold: true, invert: true });
    expect(line(doc, 'DELIVERY NOTES: Gate code 1234')).toMatchObject({ bold: true });
    expect(line(doc, 'ORDER NOTE: Call on arrival')).toMatchObject({ bold: true, invert: true });
    expect(doc).toMatchObject({ feedLines: 4, cut: 'partial' });
    for (const profile of ['escpos', 'star-line', 'starprnt', 'star-graphic'] as const)
      expect(encodeTicket(doc, { profile }).length).toBeGreaterThan(0);
  });

  it('says how it was paid and that there is nothing to collect', () => {
    const credit = driverReceipt(
      { ...order, paymentStatus: 'PAID' },
      {
        ...options,
        payments: {
          payments: [{ tender: 'CREDIT', amountCents: 3442, refunds: [] }],
          paidCents: 3442,
          dueCents: 0,
        },
      },
    );
    const text = textPreview(credit).split('\n');
    expect(text.slice(text.indexOf('PAYMENT: PAID'))).toEqual([
      'PAYMENT: PAID',
      row('Paid credit', '$34.42'),
      'PAID: CREDIT',
      'NOTHING TO COLLECT',
      'ORDER NOTE: Call on arrival',
    ]);
    expect(line(credit, 'PAID: CREDIT')?.scale).toBe(2);
    expect(textPreview(credit)).not.toContain('COLLECT $');

    const both = driverReceipt(
      { ...order, paymentStatus: 'PARTIALLY_PAID' },
      {
        ...options,
        payments: {
          payments: [
            { tender: 'CREDIT', amountCents: 2000, refunds: [] },
            { tender: 'CASH', amountCents: 442, refunds: [] },
          ],
          paidCents: 2442,
          dueCents: 1000,
        },
      },
    );
    const lines = textPreview(both).split('\n');
    expect(lines.slice(lines.indexOf('PAYMENT: PARTIALLY PAID'))).toEqual([
      'PAYMENT: PARTIALLY PAID',
      row('Paid credit', '$20.00'),
      row('Paid cash', '$4.42'),
      'COLLECT $10.00',
      'ORDER NOTE: Call on arrival',
    ]);
  });

  it('never works out what to collect itself when the hub gave no payments', () => {
    const { payments: _omit, ...rest } = options;
    const doc = driverReceipt(order, rest);
    expect(textPreview(doc)).toContain('ASK THE COUNTER WHAT TO COLLECT');
    expect(textPreview(doc)).not.toContain('COLLECT $');
  });

  it('warns the driver when the order has no customer or no address', () => {
    expect(textPreview(driverReceipt({ ...order, customer: null }, options))).toContain(
      'NO CUSTOMER ON THIS ORDER',
    );
    const { address: _a, phone: _p, ...noAddress } = customer;
    const doc = driverReceipt({ ...order, customer: noAddress }, options);
    expect(textPreview(doc)).toContain('NO ADDRESS ON THIS ORDER: ASK THE COUNTER');
    expect(textPreview(doc)).not.toContain('PHONE');
  });

  it('prints a cancelled or no-longer-delivery slip without the customer', () => {
    for (const banner of ['CANCELLED', 'NOT_DELIVERY'] as const) {
      const doc = driverReceipt(order, { ...options, banner });
      const text = textPreview(doc);
      expect(text.split('\n').slice(0, 3)).toEqual([
        banner === 'CANCELLED'
          ? '*** CANCELLED: DO NOT DELIVER ***'
          : '*** NO LONGER A DELIVERY ***',
        'DRIVER RECEIPT',
        'DELIVERY #142',
      ]);
      expect(text).toContain('Throw away the earlier driver receipt');
      for (const personal of ['Dana', '555', 'Main St', 'Gate code', 'PEPPERONI', '$'])
        expect(text).not.toContain(personal);
    }
    const changed = driverReceipt(order, { ...options, banner: 'CHANGED' });
    expect(changed.lines[0]).toMatchObject({
      text: '*** CHANGED: USE THIS ONE ***',
      bold: true,
      invert: true,
    });
    expect(textPreview(changed)).toContain('Dana Driverson');
  });

  it('wraps every line to narrow paper and strips printer control bytes', () => {
    const long: OrderCustomer = {
      ...customer,
      name: 'Dana\u001b@ “Dee” Driverson-Smythe of the Long Name Family',
      address: { ...customer.address!, line1: '12345 Very Long Boulevard Name Extension Road' },
    };
    for (const columns of [16, 42, 48]) {
      const doc = driverReceipt({ ...order, customer: long }, { ...options, columns });
      expect(() => {
        validateDocument(doc);
      }).not.toThrow();
      expect(doc.lines.every((l) => l.text.length * l.scale <= columns)).toBe(true);
    }
    expect(textPreview(driverReceipt({ ...order, customer: long }, options))).toContain(
      'Dana@ "Dee" Driverson',
    );
  });

  it('refuses an order that cannot be printed', () => {
    expect(() =>
      driverReceipt({ ...order, quote: { ok: false, errors: [] } as never }, options),
    ).toThrow(/priced/);
    expect(() => driverReceipt({ ...order, displayNumber: null }, options)).toThrow(/submitted/);
    expect(() => driverReceipt(order, { ...options, columns: 8 })).toThrow(/columns/);
  });

  it('compares two receipts by what the driver reads, not the banner, sent time or key order', () => {
    const first = driverReceipt(order, options);
    const later = driverReceipt(order, {
      ...options,
      banner: 'CHANGED',
      sentAt: '2026-11-08T02:20:00Z',
    });
    expect(sameDriverReceipt(first, later)).toBe(true);
    // A stored copy comes back from jsonb with its keys in another order.
    const stored = JSON.parse(
      JSON.stringify({
        ...first,
        lines: first.lines.map(({ text, bold, invert, scale, align }) => ({
          align,
          scale,
          invert,
          bold,
          text,
        })),
      }),
    ) as TicketDocument;
    expect(sameDriverReceipt(stored, later)).toBe(true);
    const moved = driverReceipt(
      {
        ...order,
        customer: { ...customer, address: { ...customer.address!, line1: '14 Main St' } },
      },
      options,
    );
    expect(sameDriverReceipt(first, moved)).toBe(false);
    const paid = driverReceipt(order, {
      ...options,
      payments: {
        payments: [{ tender: 'CASH', amountCents: 3442, refunds: [] }],
        paidCents: 3442,
        dueCents: 0,
      },
    });
    expect(sameDriverReceipt(first, paid)).toBe(false);
    // A manager's reprint puts its own banner first: still the same receipt.
    const reprint: TicketDocument = {
      ...first,
      lines: [
        { text: '** REPRINT **', bold: true, invert: true, scale: 1, align: 'left' },
        { text: 'REASON: Driver lost it', bold: false, invert: false, scale: 1, align: 'left' },
        ...first.lines,
      ],
    };
    expect(sameDriverReceipt(reprint, first)).toBe(true);
  });

  // Q-78 (owner 2026-11-22): salads, sides and drinks are put in the bag up front. The quote
  // here is one stored before 2026-11-24 (its free ranch names no line): the ranch prints in
  // the block as it did. A quote that names the lines is in free-items.test.ts.
  it('lists what to grab at the counter under ADD AT COUNTER, with the discount and total as before', () => {
    const discounted: DriverReceiptOrder = {
      ...order,
      quote: {
        ...quote,
        adjustments: [
          {
            id: 'manual:1',
            kind: 'MANUAL',
            label: 'Manager discount',
            cents: -300,
            lineIds: [],
            requiresManager: true,
          },
        ],
        discountCents: 300,
        totalCents: 3142,
        complimentary: [
          { ruleId: 'ranch', label: 'Ranch', quantity: 1, declined: false, reasons: [] },
        ],
      },
    };
    const doc = driverReceipt(discounted, {
      ...options,
      payments: { payments: [], paidCents: 0, dueCents: 3142 },
      // The hub's counter list no longer carries free items; the slip reads the quote.
      counter: [
        { quantity: 1, name: '2L COKE' },
        { quantity: 2, name: 'SALAD', details: ['Ranch dressing'] },
      ],
    });
    expect(textPreview(doc).split('\n').slice(12)).toEqual([
      dash,
      row('1x LG PEPPERONI', '$20.99'),
      '  LEFT: MUSHROOM',
      '  NOTE: Well done',
      row('1x 2L COKE', '$3.99'),
      dash,
      'ADD AT COUNTER',
      '1x 2L COKE',
      '2x SALAD',
      '  Ranch dressing',
      '1x Ranch (FREE)',
      dash,
      row('Subtotal', '$24.98'),
      row('Discounts', '-$3.00'),
      row('Delivery', '$7.00'),
      row('Tax', '$2.44'),
      row('TOTAL', '$31.42'),
      'PAYMENT: UNPAID',
      'COLLECT $31.42',
      'ORDER NOTE: Call on arrival',
    ]);
    expect(line(doc, 'ADD AT COUNTER')).toMatchObject({ bold: true, invert: true });
    expect(line(doc, '1x Ranch (FREE)')).toMatchObject({ bold: true });
    // Nothing to add: no section, and the slip reads as before.
    const plain = driverReceipt(order, { ...options, counter: [] });
    expect(textPreview(plain)).toBe(textPreview(driverReceipt(order, options)));
    expect(textPreview(plain)).not.toContain('ADD AT COUNTER');
  });
});
