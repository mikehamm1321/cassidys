import { describe, expect, it } from 'vitest';
import { OrderTendersSchema, type OrderTenders, type QuoteOk } from '@cassidys/contracts';
import {
  receiptPayments,
  receiptTicket,
  reprintByText,
  textPreview,
  encodeTicket,
  type ReceiptOrder,
  type ReceiptOptions,
} from '../src/index';

const quote: QuoteOk = {
  ok: true,
  lines: [
    {
      lineId: 'pizza',
      itemId: 'pizza',
      itemName: 'Cheese',
      variantId: 'lg',
      variantName: 'Large',
      sizeKey: 'lg',
      quantity: 2,
      taxCategoryId: 'food',
      components: [],
      unitCents: 2099,
      extendedCents: 4198,
      discountCents: 300,
      taxableCents: 3898,
      toppingCount: 0,
      kitchen: {
        name: 'LG HALF COMBO / HALF CHEESE',
        modifiers: [
          { portion: 'LEFT', action: 'REMOVE', label: 'NO ONION' },
          { portion: 'RIGHT', action: 'ADD', label: 'PEPPERONI' },
        ],
        note: 'Well done',
      },
    },
  ],
  adjustments: [
    {
      id: 'coupon',
      kind: 'COUPON',
      label: 'Large pizza coupon',
      cents: -300,
      lineIds: ['pizza'],
      requiresManager: false,
    },
  ],
  fees: [{ kind: 'DELIVERY', label: 'Delivery', cents: 300, taxable: false }],
  taxes: [{ taxCategoryId: 'food', rateBps: 975, taxableCents: 3898, taxCents: 380 }],
  subtotalCents: 4198,
  discountCents: 300,
  feeCents: 300,
  taxCents: 380,
  totalCents: 4578,
  explanation: [],
  suggestions: [],
  warnings: [],
  complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 1, declined: false, reasons: [] }],
};
const order: ReceiptOrder & { quote: QuoteOk } = {
  displayNumber: 42,
  fulfillment: { type: 'DELIVERY' },
  fulfillmentStatus: 'IN_PRODUCTION',
  paymentStatus: 'UNPAID',
  submittedAt: '2026-11-08T01:05:00Z',
  quote,
};
const options: ReceiptOptions = {
  columns: 48,
  storeName: "Cassidy's Pizza",
  timeZone: 'America/Los_Angeles',
  promisedAt: '2026-11-08T01:30:00Z',
};

describe('customer receipt', () => {
  // Q-79: paid before its day, an order taken ahead has no number yet.
  it('an order taken for a later day prints its day and time where the number would be', () => {
    const ahead = {
      ...order,
      displayNumber: null,
      fulfillmentStatus: 'ACCEPTED' as const,
      // Saturday 21 November 2026, 6:00 PM in Watsonville.
      fulfillment: { type: 'PICKUP' as const, scheduledAt: '2026-11-22T02:00:00.000Z' },
    };
    const doc = receiptTicket(ahead, { ...options, columns: 42 });
    const out = textPreview(doc);
    expect(out).toContain('Order for Sat Nov 21, 6:00 PM');
    expect(out).not.toContain('#');
    expect(out).not.toContain('null');
    expect(out).toMatchSnapshot();
    expect(() => receiptTicket({ ...ahead, fulfillment: { type: 'PICKUP' } }, options)).toThrow(
      'A submitted order is required',
    );
  });
  it('refuses a failed quote even if a caller supplies a display number', () => {
    expect(() =>
      receiptTicket(
        {
          ...order,
          quote: {
            ok: false,
            errors: [{ code: 'OUT_OF_ZONE', message: 'Select an address', suggestions: [] }],
          },
        },
        options,
      ),
    ).toThrow('A priced order is required');
  });
  it.each([42, 48])('snapshots discounts, tax, fees and portions at %i columns', (columns) => {
    const doc = receiptTicket(order, { ...options, columns });
    expect(textPreview(doc)).toMatchSnapshot();
    expect(textPreview(doc)).toContain('$45.78');
    expect(textPreview(doc)).toContain('PAYMENT: UNPAID');
    expect(textPreview(doc)).toContain('PROMISED 2026-11-07 17:30');
    expect(textPreview(doc)).not.toContain('BALANCE');
    for (const line of doc.lines)
      expect(line.text.length * line.scale).toBeLessThanOrEqual(columns);
    for (const profile of ['escpos', 'star-line', 'starprnt', 'star-graphic'] as const)
      expect(encodeTicket(doc, { profile, widthDots: 576 }).length).toBeGreaterThan(0);
  });
  it('uses every supplied hub total without recomputing from lines or rates', () => {
    const doc = receiptTicket(
      {
        ...order,
        quote: {
          ...quote,
          subtotalCents: 12345,
          discountCents: 678,
          feeCents: 901,
          taxCents: 234,
          totalCents: 56789,
        },
      },
      options,
    );
    const text = textPreview(doc);
    for (const amount of ['$123.45', '-$6.78', '$9.01', '$2.34', '$567.89'])
      expect(text).toContain(amount);
  });
  it('wraps long labels without losing right-aligned amounts and strips commands', () => {
    const copy = structuredClone(order);
    copy.quote.lines[0]!.kitchen.name =
      'Very long pizza name with many selections '.repeat(3) + '\x1b\x00';
    const doc = receiptTicket(copy, { ...options, columns: 16, storeName: 'Cássidy’s\x1b Pizza' });
    for (const row of doc.lines) expect(row.text.length * row.scale).toBeLessThanOrEqual(16);
    expect(textPreview(doc)).toContain('$41.98');
    expect(textPreview(doc)).not.toContain('\x1b');
    expect(doc.lines.find((l) => l.text.endsWith('$41.98'))!.text.length).toBe(16);
  });
  it('shows table, cancellation, reprint reason and opt-in blank tip line', () => {
    const doc = receiptTicket(
      {
        ...order,
        fulfillment: { type: 'DINE_IN', tableNumber: '4', note: 'Call at counter' },
        fulfillmentStatus: 'CANCELLED',
      },
      { ...options, reprintReason: 'Customer copy', tipLine: true },
    );
    expect(textPreview(doc)).toMatchSnapshot();
    expect(doc.lines.find((l) => l.text === '*** CANCELLED ***')).toMatchObject({
      bold: true,
      invert: true,
    });
    expect(textPreview(doc)).toContain('DINE-IN T4 #42');
    expect(textPreview(doc)).toContain('TIP:');
    expect(textPreview(receiptTicket(order, options))).not.toContain('TIP:');
  });
  it.each([
    'PARTIALLY_PAID',
    'PAID',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
    'COMPED',
    'DISPUTED',
  ] as const)('prints supplied %s status without inferring tender or change', (paymentStatus) => {
    const text = textPreview(receiptTicket({ ...order, paymentStatus }, options));
    expect(text).toContain(`PAYMENT: ${paymentStatus.replaceAll('_', ' ')}`);
    expect(text).not.toMatch(/CASH|CARD|CHANGE|BALANCE/);
  });
  // Owner, 2026-11-24: free items are named on the driver's receipt only.
  it('prints no free item, earned or declined, and keeps its input unchanged', () => {
    expect(order.quote.complimentary[0]).toMatchObject({ quantity: 1, declined: false });
    const earned = structuredClone(order);
    expect(textPreview(receiptTicket(earned, options))).not.toMatch(/Ranch|FREE/);
    expect(earned).toEqual(order);
    const copy = structuredClone(order);
    copy.quote.complimentary[0]!.declined = true;
    const before = structuredClone(copy);
    expect(textPreview(receiptTicket(copy, options))).not.toMatch(/Ranch|FREE/);
    expect(copy).toEqual(before);
  });
  it('renders very large safe cent amounts exactly', () => {
    const text = textPreview(
      receiptTicket(
        { ...order, quote: { ...quote, totalCents: Number.MAX_SAFE_INTEGER } },
        options,
      ),
    );
    expect(text).toContain('$90071992547409.91');
  });
  it('a reprint says who and when under its reason, in the shop`s time, 12-hour, no seconds', () => {
    // 2026-11-24T05:42:30Z is 9:42 PM on Nov 23 in Los Angeles (PST).
    const at = new Date('2026-11-24T05:42:30Z');
    expect(reprintByText('Maria G.', at, 'America/Los_Angeles')).toBe('BY: Maria G. 11/23 9:42 PM');
    expect(reprintByText('María “Mo” G.', at, 'America/Los_Angeles')).toBe(
      'BY: Maria "Mo" G. 11/23 9:42 PM',
    );
    expect(reprintByText('Sam', new Date('2026-07-04T16:05:00Z'), 'America/New_York')).toBe(
      'BY: Sam 7/4 12:05 PM',
    );
    for (const missing of [null, '', '  ', '\n'])
      expect(reprintByText(missing, at, 'America/Los_Angeles')).toBe('BY: staff 11/23 9:42 PM');
    expect(() => reprintByText('Sam', new Date(NaN), 'America/Los_Angeles')).toThrow();
    const by = 'BY: Maria G. 11/23 9:42 PM';
    const lines = textPreview(
      receiptTicket(order, { ...options, reprintReason: 'Customer copy', reprintBy: by }),
    ).split('\n');
    expect(lines.slice(1, 4)).toEqual(['** REPRINT **', 'REASON: Customer copy', by]);
    // Without the banner there is no BY line: a first receipt is not a reprint.
    expect(textPreview(receiptTicket(order, { ...options, reprintBy: by }))).not.toContain('BY:');
    const narrow = receiptTicket(order, {
      ...options,
      columns: 32,
      reprintReason: 'Customer copy',
      reprintBy: reprintByText('Maximiliana Montgomery-Wolfe Jr.', at, 'America/Los_Angeles'),
    });
    for (const line of narrow.lines) expect(line.text.length).toBeLessThanOrEqual(32);
    expect(textPreview(narrow)).toContain(
      'REASON: Customer copy\nBY: Maximiliana Montgomery-Wolfe\nJr. 11/23 9:42 PM\n',
    );
  });
  it('rejects drafts, invalid money, dates, widths and empty reprint reasons', () => {
    expect(() => receiptTicket({ ...order, displayNumber: null }, options)).toThrow();
    expect(() => receiptTicket({ ...order, submittedAt: null }, options)).toThrow();
    for (const totalCents of [1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, -1])
      expect(() => receiptTicket({ ...order, quote: { ...quote, totalCents } }, options)).toThrow();
    expect(() => receiptTicket(order, { ...options, reprintReason: ' ' })).toThrow();
    expect(() => receiptTicket(order, { ...options, promisedAt: 'bad' })).toThrow();
    expect(() => receiptTicket(order, { ...options, columns: 10 })).toThrow();
  });
});

/** The hub's payment list for one order, as `GET /orders/:id/tenders` answers it. */
let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
function tenders(
  dueCents: number,
  payments: {
    tender: 'CASH' | 'CREDIT' | 'DRIVER_CASH' | 'CARD_READER';
    amountCents: number;
    tenderedCents?: number;
    changeCents?: number;
    undone?: boolean;
    refunds?: number[];
  }[],
): OrderTenders {
  return OrderTendersSchema.parse({
    dueCents,
    orderRevision: 3,
    payments: payments.map((p) => ({
      paymentId: id(),
      tender: p.tender,
      amountCents: p.amountCents,
      ...(p.tenderedCents === undefined
        ? {}
        : { tenderedCents: p.tenderedCents, changeCents: p.changeCents }),
      recordedAt: '2026-11-08T01:10:00Z',
      recordedBy: 'Sam',
      undone: p.undone ?? false,
      canUndo: false,
      refunds: (p.refunds ?? []).map((amountCents) => ({
        refundId: id(),
        amountCents,
        reason: 'Cold pizza',
        refundedAt: '2026-11-08T02:00:00Z',
        refundedBy: 'Manager',
      })),
      refundedCents: (p.refunds ?? []).reduce((n, c) => n + c, 0),
    })),
  });
}
const paidOrder = { ...order, paymentStatus: 'PAID' as const };

describe('customer receipt payments block (split tenders)', () => {
  const cases: [string, ReceiptOrder, OrderTenders][] = [
    [
      'one cash payment with change',
      paidOrder,
      tenders(0, [{ tender: 'CASH', amountCents: 4578, tenderedCents: 5000, changeCents: 422 }]),
    ],
    ['one credit payment', paidOrder, tenders(0, [{ tender: 'CREDIT', amountCents: 4578 }])],
    [
      'a split, cash then credit',
      paidOrder,
      tenders(0, [
        { tender: 'CASH', amountCents: 2000, tenderedCents: 2000, changeCents: 0 },
        { tender: 'CREDIT', amountCents: 2578 },
      ]),
    ],
    [
      'a partly paid order',
      { ...order, paymentStatus: 'PARTIALLY_PAID' },
      tenders(2578, [{ tender: 'CASH', amountCents: 2000, tenderedCents: 2500, changeCents: 500 }]),
    ],
    [
      'a refund on a completed order',
      { ...order, fulfillmentStatus: 'COMPLETED', paymentStatus: 'PARTIALLY_REFUNDED' },
      tenders(0, [{ tender: 'CREDIT', amountCents: 4578, refunds: [500, 78] }]),
    ],
    [
      'an undone payment, recorded again as credit',
      paidOrder,
      tenders(0, [
        { tender: 'CASH', amountCents: 4578, tenderedCents: 5000, changeCents: 422, undone: true },
        { tender: 'CREDIT', amountCents: 4578 },
      ]),
    ],
  ];
  for (const columns of [42, 48]) {
    it.each(cases)(`%s at ${columns} columns`, (_name, receiptOrder, list) => {
      const doc = receiptTicket(receiptOrder, {
        ...options,
        columns,
        payments: receiptPayments(list),
      });
      expect(textPreview(doc)).toMatchSnapshot();
      for (const line of doc.lines)
        expect(line.text.length * line.scale).toBeLessThanOrEqual(columns);
      for (const profile of ['escpos', 'star-line', 'starprnt', 'star-graphic'] as const)
        expect(encodeTicket(doc, { profile, widthDots: 576 }).length).toBeGreaterThan(0);
    });
  }
  it('escpos bytes of a split, for the printer', () => {
    const doc = receiptTicket(paidOrder, {
      ...options,
      payments: receiptPayments(cases[2]![2]),
    });
    expect(Buffer.from(encodeTicket(doc, { profile: 'escpos' })).toString('hex')).toMatchSnapshot();
  });

  it('shows each standing payment, its change and refunds; paid and balance as the hub says', () => {
    const text = (list: OrderTenders, o: ReceiptOrder = paidOrder) =>
      textPreview(receiptTicket(o, { ...options, payments: receiptPayments(list) }));
    const split = text(cases[2]![2]).split('\n');
    expect(split.filter((l) => /^(Cash|Credit) /.test(l))).toEqual([
      'Cash' + '$20.00'.padStart(44),
      'Credit' + '$25.78'.padStart(42),
    ]);
    expect(split).toContain('Paid' + '$45.78'.padStart(44));
    expect(split.some((l) => l.startsWith('Balance due'))).toBe(false);
    const cash = text(cases[0]![2]);
    expect(cash).toContain('  Tendered' + '$50.00'.padStart(38));
    expect(cash).toContain('  Change' + '$4.22'.padStart(40));
    const part = text(cases[3]![2], cases[3]![1]).split('\n');
    expect(part).toContain('Paid' + '$20.00'.padStart(44));
    expect(part).toContain('Balance due' + '$25.78'.padStart(37));
    const refund = text(cases[4]![2], cases[4]![1]).split('\n');
    expect(refund.filter((l) => l.startsWith('Refund credit'))).toHaveLength(2);
    expect(refund).toContain('Refund credit' + '-$5.00'.padStart(35));
    expect(refund).toContain('Paid' + '$40.00'.padStart(44));
    const undone = text(cases[5]![2]);
    expect(undone).not.toMatch(/^Cash/m);
    expect(undone).not.toContain('Tendered');
    expect(undone).toContain('Paid' + '$45.78'.padStart(44));
  });

  it('maps driver cash and the hub reader; credit never carries tendered or change', () => {
    expect(
      receiptPayments(
        tenders(0, [
          { tender: 'DRIVER_CASH', amountCents: 100 },
          { tender: 'CARD_READER', amountCents: 200 },
        ]),
      ),
    ).toEqual({
      payments: [
        { tender: 'CASH', amountCents: 100, refunds: [] },
        { tender: 'CREDIT', amountCents: 200, refunds: [] },
      ],
      paidCents: 300,
      dueCents: 0,
    });
    const bad = {
      payments: [
        {
          tender: 'CREDIT' as const,
          amountCents: 1,
          tenderedCents: 1,
          changeCents: 0,
          refunds: [],
        },
      ],
      paidCents: 1,
      dueCents: 0,
    };
    expect(() => receiptTicket(paidOrder, { ...options, payments: bad })).toThrow();
    for (const paidCents of [-1, 1.5, NaN])
      expect(() =>
        receiptTicket(paidOrder, {
          ...options,
          payments: { payments: [], paidCents, dueCents: 0 },
        }),
      ).toThrow();
    expect(() =>
      receiptTicket(paidOrder, {
        ...options,
        payments: { payments: [], paidCents: 0, dueCents: -1 },
      }),
    ).toThrow();
  });

  it('fits the narrowest supported paper with very large amounts', () => {
    const doc = receiptTicket(paidOrder, {
      ...options,
      columns: 16,
      payments: receiptPayments(
        tenders(0, [
          {
            tender: 'CASH',
            amountCents: 9_999_999_999,
            tenderedCents: 9_999_999_999,
            changeCents: 0,
            refunds: [9_999_999_999],
          },
        ]),
      ),
    });
    for (const row of doc.lines) expect(row.text.length * row.scale).toBeLessThanOrEqual(16);
    expect(textPreview(doc)).toContain('-$99999999.99');
  });

  // Q-78: salads, sides and drinks leave the kitchen ticket, never the receipt. Owner,
  // 2026-11-24: the free ranch is not on the receipt; a Ranch that was bought is a line.
  it('still lists the counter items and the discounts, and no free ranch', () => {
    const extra = (lineId: string, name: string, cents: number) => ({
      ...quote.lines[0]!,
      lineId,
      itemId: lineId,
      quantity: 1,
      unitCents: cents,
      extendedCents: cents,
      discountCents: 0,
      taxableCents: cents,
      kitchen: { name, modifiers: [] },
    });
    const text = textPreview(
      receiptTicket(
        {
          ...order,
          quote: {
            ...quote,
            lines: [
              ...quote.lines,
              extra('salad', 'SALAD', 979),
              extra('side', 'SIDE OF RANCH', 75),
              extra('soda', '2 LITER SODA', 499),
            ],
          },
        },
        options,
      ),
    ).split('\n');
    const row = (label: string, amount: string) => label.padEnd(48 - amount.length) + amount;
    for (const expected of [
      row('2x LG HALF COMBO / HALF CHEESE', '$41.98'),
      row('1x SALAD', '$9.79'),
      row('1x SIDE OF RANCH', '$0.75'),
      row('1x 2 LITER SODA', '$4.99'),
      row('Large pizza coupon', '-$3.00'),
      row('Discounts', '-$3.00'),
    ])
      expect(text).toContain(expected);
    expect(text.filter((l) => /ranch|free/i.test(l))).toEqual([row('1x SIDE OF RANCH', '$0.75')]);
    // The pricing details follow the last line directly.
    expect(text[text.indexOf(row('1x 2 LITER SODA', '$4.99')) + 1]).toBe('PRICING DETAILS');
  });
});
