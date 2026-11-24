import { describe, expect, it } from 'vitest';
import {
  OrderTendersSchema,
  type OrderPaymentKind,
  type OrderTenders,
  type QuoteOk,
} from '@cassidys/contracts';
import {
  driverReceipt,
  encodeTicket,
  receiptPayments,
  receiptTicket,
  textPreview,
  type DriverReceiptOrder,
  type ReceiptOrder,
  type TicketDocument,
} from '../src/index';

/**
 * ADR-0019 (owner, 2026-11-24): a customer's credit pays for an order, as a third kind of
 * payment beside Cash and Credit. The receipts name it "Customer credit"; it never shows
 * Tendered or Change; it counts in Paid like any payment. Expected lines worked out by hand.
 */
const baseQuote = (totalCents: number): QuoteOk => ({
  ok: true,
  lines: [
    {
      lineId: 'pizza',
      itemId: 'pizza',
      itemName: 'Cheese',
      variantId: 'lg',
      variantName: 'Large',
      sizeKey: 'lg',
      quantity: 1,
      taxCategoryId: 'food',
      components: [],
      unitCents: totalCents,
      extendedCents: totalCents,
      discountCents: 0,
      taxableCents: totalCents,
      toppingCount: 0,
      kitchen: { name: 'LG CHEESE', modifiers: [] },
    },
  ],
  adjustments: [],
  fees: [],
  taxes: [],
  subtotalCents: totalCents,
  discountCents: 0,
  feeCents: 0,
  taxCents: 0,
  totalCents,
  explanation: [],
  suggestions: [],
  warnings: [],
  complimentary: [],
});

let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
interface P {
  tender: OrderPaymentKind;
  amountCents: number;
  tenderedCents?: number;
  changeCents?: number;
  undone?: boolean;
  refunds?: number[];
}
function tenders(dueCents: number, payments: P[]): OrderTenders {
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

const row = (label: string, amount: string, columns: number) =>
  label.padEnd(columns - amount.length) + amount;
const tail = (doc: TicketDocument, from: string): string[] => {
  const lines = textPreview(doc).split('\n');
  return lines.slice(lines.findIndex((l) => l.startsWith(from)));
};
const fits = (doc: TicketDocument) => {
  for (const l of doc.lines) expect(l.text.length * l.scale).toBeLessThanOrEqual(doc.columns);
};

describe('receiptPayments: every kind the hub can list', () => {
  it('maps each kind explicitly; a payment by customer credit stays itself', () => {
    const kinds: [OrderPaymentKind, string][] = [
      ['CASH', 'CASH'],
      ['DRIVER_CASH', 'CASH'],
      ['CREDIT', 'CREDIT'],
      ['CARD_READER', 'CREDIT'],
      ['CUSTOMER_CREDIT', 'CUSTOMER_CREDIT'],
    ];
    for (const [kind, expected] of kinds) {
      const out = receiptPayments(tenders(0, [{ tender: kind, amountCents: 100 }]));
      expect(out.payments.map((p) => p.tender)).toEqual([expected]);
    }
  });
  it('carries no tendered or change for it and sums it into paid', () => {
    expect(
      receiptPayments(
        tenders(0, [
          { tender: 'CUSTOMER_CREDIT', amountCents: 2000 },
          { tender: 'CASH', amountCents: 2578, tenderedCents: 3000, changeCents: 422 },
        ]),
      ),
    ).toEqual({
      payments: [
        { tender: 'CUSTOMER_CREDIT', amountCents: 2000, refunds: [] },
        { tender: 'CASH', amountCents: 2578, tenderedCents: 3000, changeCents: 422, refunds: [] },
      ],
      paidCents: 4578,
      dueCents: 0,
    });
  });
  it('leaves an undone payment by customer credit out of everything', () => {
    expect(
      receiptPayments(
        tenders(0, [
          { tender: 'CUSTOMER_CREDIT', amountCents: 4578, undone: true },
          { tender: 'CASH', amountCents: 4578, tenderedCents: 4578, changeCents: 0 },
        ]),
      ),
    ).toEqual({
      payments: [
        { tender: 'CASH', amountCents: 4578, tenderedCents: 4578, changeCents: 0, refunds: [] },
      ],
      paidCents: 4578,
      dueCents: 0,
    });
  });
});

describe("customer's receipt with a payment by customer credit", () => {
  const order: ReceiptOrder = {
    displayNumber: 42,
    fulfillment: { type: 'PICKUP' },
    fulfillmentStatus: 'IN_PRODUCTION',
    paymentStatus: 'PAID',
    submittedAt: '2026-11-08T01:05:00Z',
    quote: baseQuote(4578),
  };
  const make = (columns: number, list: OrderTenders, o: ReceiptOrder = order) =>
    receiptTicket(o, {
      columns,
      storeName: "Cassidy's Pizza",
      timeZone: 'America/Los_Angeles',
      payments: receiptPayments(list),
    });

  for (const columns of [48, 42, 32]) {
    describe(`${columns} columns`, () => {
      const r = (label: string, amount: string) => row(label, amount, columns);
      it('(a) paid whole by customer credit', () => {
        const doc = make(columns, tenders(0, [{ tender: 'CUSTOMER_CREDIT', amountCents: 4578 }]));
        expect(tail(doc, 'PAYMENT:')).toEqual([
          'PAYMENT: PAID',
          r('Customer credit', '$45.78'),
          r('Paid', '$45.78'),
        ]);
        fits(doc);
        for (const profile of ['escpos', 'star-line', 'starprnt', 'star-graphic'] as const)
          expect(encodeTicket(doc, { profile, widthDots: 576 }).length).toBeGreaterThan(0);
      });
      it('(b) part customer credit, part cash with change', () => {
        const doc = make(
          columns,
          tenders(0, [
            { tender: 'CUSTOMER_CREDIT', amountCents: 2000 },
            { tender: 'CASH', amountCents: 2578, tenderedCents: 3000, changeCents: 422 },
          ]),
        );
        expect(tail(doc, 'PAYMENT:')).toEqual([
          'PAYMENT: PAID',
          r('Customer credit', '$20.00'),
          r('Cash', '$25.78'),
          r('  Tendered', '$30.00'),
          r('  Change', '$4.22'),
          r('Paid', '$45.78'),
        ]);
        fits(doc);
      });
      it('(c) part customer credit, the rest still to pay', () => {
        const doc = make(
          columns,
          tenders(2578, [{ tender: 'CUSTOMER_CREDIT', amountCents: 2000 }]),
          { ...order, paymentStatus: 'PARTIALLY_PAID' },
        );
        expect(tail(doc, 'PAYMENT:')).toEqual([
          'PAYMENT: PARTIALLY PAID',
          r('Customer credit', '$20.00'),
          r('Paid', '$20.00'),
          r('Balance due', '$25.78'),
        ]);
        fits(doc);
      });
      it('a refund on it says customer credit; an undone one prints nothing', () => {
        const refunded = make(
          columns,
          tenders(0, [{ tender: 'CUSTOMER_CREDIT', amountCents: 4578, refunds: [500] }]),
          { ...order, paymentStatus: 'PARTIALLY_REFUNDED' },
        );
        expect(tail(refunded, 'PAYMENT:')).toEqual([
          'PAYMENT: PARTIALLY REFUNDED',
          r('Customer credit', '$45.78'),
          r('Refund customer credit', '-$5.00'),
          r('Paid', '$40.78'),
        ]);
        fits(refunded);
        const undone = make(
          columns,
          tenders(0, [
            { tender: 'CUSTOMER_CREDIT', amountCents: 4578, undone: true },
            { tender: 'CREDIT', amountCents: 4578 },
          ]),
        );
        expect(tail(undone, 'PAYMENT:')).toEqual([
          'PAYMENT: PAID',
          r('Credit', '$45.78'),
          r('Paid', '$45.78'),
        ]);
      });
    });
  }

  it('refuses tendered and change on a payment by customer credit', () => {
    const bad = {
      payments: [
        {
          tender: 'CUSTOMER_CREDIT' as const,
          amountCents: 100,
          tenderedCents: 100,
          changeCents: 0,
          refunds: [],
        },
      ],
      paidCents: 100,
      dueCents: 0,
    };
    expect(() =>
      receiptTicket(order, {
        columns: 48,
        storeName: "Cassidy's Pizza",
        timeZone: 'America/Los_Angeles',
        payments: bad,
      }),
    ).toThrow();
  });
});

describe("driver's receipt with a payment by customer credit", () => {
  const order: DriverReceiptOrder = {
    displayNumber: 142,
    fulfillment: { type: 'DELIVERY' },
    paymentStatus: 'PAID',
    submittedAt: '2026-11-08T02:05:00Z',
    quote: baseQuote(3442),
    customer: null,
  };
  const make = (columns: number, list: OrderTenders, o: DriverReceiptOrder = order) =>
    driverReceipt(o, {
      columns,
      timeZone: 'America/Los_Angeles',
      sentAt: '2026-11-08T02:06:00Z',
      payments: receiptPayments(list),
    });

  for (const columns of [48, 42, 32]) {
    const r = (label: string, amount: string) => row(label, amount, columns);
    it(`(a) paid whole by customer credit, ${columns} columns`, () => {
      const doc = make(columns, tenders(0, [{ tender: 'CUSTOMER_CREDIT', amountCents: 3442 }]));
      const text = tail(doc, 'PAYMENT:');
      expect(text.slice(0, 2)).toEqual(['PAYMENT: PAID', r('Paid customer credit', '$34.42')]);
      expect(text.at(-1)).toBe('NOTHING TO COLLECT');
      expect(text.join(' ')).toContain('PAID: CUSTOMER CREDIT');
      expect(text.join('\n')).not.toContain('COLLECT $');
      fits(doc);
    });
    it(`(b) part customer credit, part cash, ${columns} columns`, () => {
      const doc = make(
        columns,
        tenders(0, [
          { tender: 'CUSTOMER_CREDIT', amountCents: 2000 },
          { tender: 'CASH', amountCents: 1442, tenderedCents: 2000, changeCents: 558 },
        ]),
      );
      const text = tail(doc, 'PAYMENT:');
      expect(text.slice(0, 3)).toEqual([
        'PAYMENT: PAID',
        r('Paid customer credit', '$20.00'),
        r('Paid cash', '$14.42'),
      ]);
      expect(text.join('\n')).not.toMatch(/Tendered|Change/);
      expect(text.join(' ')).toContain('PAID: CASH AND CUSTOMER CREDIT');
      fits(doc);
    });
    it(`(c) part customer credit, the driver collects the rest, ${columns} columns`, () => {
      const doc = make(columns, tenders(1442, [{ tender: 'CUSTOMER_CREDIT', amountCents: 2000 }]), {
        ...order,
        paymentStatus: 'PARTIALLY_PAID',
      });
      const text = tail(doc, 'PAYMENT:');
      expect(text.slice(0, 2)).toEqual([
        'PAYMENT: PARTIALLY PAID',
        r('Paid customer credit', '$20.00'),
      ]);
      expect(text.slice(2).join(' ')).toBe('COLLECT $14.42');
      fits(doc);
    });
  }

  it('closing line for every mix of kinds, exact at 48 columns (24 wide in double size)', () => {
    const cases: [P['tender'][], string[]][] = [
      [['CASH'], ['PAID: CASH']],
      [['CREDIT'], ['PAID: CREDIT']],
      [['CUSTOMER_CREDIT'], ['PAID: CUSTOMER CREDIT']],
      [['CASH', 'CREDIT'], ['PAID: CASH AND CREDIT']],
      [
        ['CASH', 'CUSTOMER_CREDIT'],
        ['PAID: CASH AND CUSTOMER', 'CREDIT'],
      ],
      [
        ['CREDIT', 'CUSTOMER_CREDIT'],
        ['PAID: CREDIT AND', 'CUSTOMER CREDIT'],
      ],
      [
        ['CUSTOMER_CREDIT', 'CREDIT', 'CASH'],
        ['PAID: CASH, CREDIT AND', 'CUSTOMER CREDIT'],
      ],
      // Driver cash and the hub's reader are cash and credit; two of one kind are one word.
      [['DRIVER_CASH', 'CASH', 'CARD_READER'], ['PAID: CASH AND CREDIT']],
    ];
    for (const [kinds, expected] of cases) {
      const doc = make(
        48,
        tenders(
          0,
          kinds.map((tender) => ({ tender, amountCents: 100 })),
        ),
      );
      const text = tail(doc, 'PAYMENT:');
      const start = text.findIndex((l) => l.startsWith('PAID:'));
      expect(text.slice(start, start + expected.length)).toEqual(expected);
      expect(text[start + expected.length]).toBe('NOTHING TO COLLECT');
      for (const l of doc.lines.filter((x) => expected.includes(x.text)))
        expect(l).toMatchObject({ scale: 2, bold: true });
    }
  });
  it('closing line wraps whole words at 42 and 32 columns for the longest mix', () => {
    for (const columns of [42, 32]) {
      const doc = make(
        columns,
        tenders(0, [
          { tender: 'CASH', amountCents: 100 },
          { tender: 'CREDIT', amountCents: 100 },
          { tender: 'CUSTOMER_CREDIT', amountCents: 100 },
        ]),
      );
      const big = doc.lines.filter((l) => l.scale === 2).map((l) => l.text);
      expect(big.join(' ')).toContain('PAID: CASH, CREDIT AND CUSTOMER CREDIT');
      fits(doc);
    }
  });
});
