import { describe, expect, it } from 'vitest';
import type { PricedLine } from '@cassidys/contracts';
import {
  dailyJournal,
  DEFAULT_JOURNAL_ACCOUNTS,
  JournalUnbalancedError,
  type JournalQuote,
  type MoneyPosting,
  type OrderChange,
  type OrderMoneyState,
} from '../src/reports/journal';

function line(cents: number, taxCategoryId = 'food'): PricedLine {
  return {
    lineId: `l${String(cents)}`,
    itemId: 'x',
    itemName: 'x',
    variantId: 'large',
    variantName: 'Large',
    sizeKey: 'large',
    quantity: 1,
    taxCategoryId,
    components: [],
    unitCents: cents,
    extendedCents: cents,
    discountCents: 0,
    taxableCents: cents,
    toppingCount: 0,
    kitchen: { name: '', modifiers: [] },
  };
}

function quote(lines: PricedLine[], tax: number, discount = 0, fee = 0): JournalQuote {
  const subtotal = lines.reduce((s, l) => s + l.extendedCents, 0);
  return {
    lines,
    fees: fee === 0 ? [] : [{ kind: 'DELIVERY', label: 'Delivery', cents: fee, taxable: false }],
    subtotalCents: subtotal,
    discountCents: discount,
    feeCents: fee,
    taxCents: tax,
    totalCents: subtotal - discount + fee + tax,
  };
}

const none: OrderMoneyState = { counted: false, quote: null, paidCents: 0 };
const sold = (q: JournalQuote, paidCents = 0): OrderMoneyState => ({
  counted: true,
  quote: q,
  paidCents,
});
const cancelled = (paidCents: number): OrderMoneyState => ({
  counted: false,
  quote: null,
  paidCents,
});
const change = (id: string, before: OrderMoneyState, after: OrderMoneyState): OrderChange => ({
  id,
  before,
  after,
});

let tx = 0;
/** A card payment as the ledger posts it: clearing +charge, tips −tip (the order part lowers what is owed). */
function cardPaid(amount: number, tip = 0): MoneyPosting[] {
  const transactionId = `t${String(++tx)}`;
  const out: MoneyPosting[] = [
    { account: 'CARD_CLEARING', cents: amount + tip, source: 'CARD_CAPTURED', transactionId },
  ];
  if (tip > 0)
    out.push({ account: 'TIPS_PAYABLE', cents: -tip, source: 'CARD_CAPTURED', transactionId });
  return out;
}
function cashPaid(amount: number): MoneyPosting[] {
  return [
    { account: 'CASH', cents: amount, source: 'CASH_CAPTURED', transactionId: `t${String(++tx)}` },
  ];
}

const rows = (orders: OrderChange[], money: MoneyPosting[] = []) =>
  dailyJournal('2026-11-09', orders, money)?.lines.map((l) => [
    l.account,
    l.taxCategoryId ?? '',
    l.debitCents,
    l.creditCents,
  ]) ?? null;

describe('daily sales journal (M9-T10)', () => {
  // A: pizza 34.29 + soda 4.99, $3 off, tax 2.62 → 38.90; card 38.90 + 6.00 tip.
  // B: delivery, pizza 20.00 + fee 3.00, tax 1.55 → 24.55; driver cash 24.55.
  // C: wings 8.99, tax 0.70 → 9.69; not paid yet.
  const qa = quote([line(3429), line(499, 'beverage')], 262, 300);
  const qb = quote([line(2000)], 155, 0, 300);
  const qc = quote([line(899)], 70);

  it('balances a day of sales against card, cash, card tips and what is unpaid', () => {
    const entry = dailyJournal(
      '2026-11-09',
      [
        change('A', none, sold(qa, 3890)),
        change('B', none, sold(qb, 2455)),
        change('C', none, sold(qc)),
      ],
      [...cardPaid(3890, 600), ...cashPaid(2455)],
    );
    expect(entry?.number).toBe('POS-20261109');
    expect(
      entry?.lines.map((l) => [l.account, l.taxCategoryId ?? '', l.debitCents, l.creditCents]),
    ).toEqual([
      ['CASH', '', 2455, 0],
      ['CARD_CLEARING', '', 4490, 0],
      ['UNPAID_ORDERS', '', 969, 0],
      ['DISCOUNTS', '', 300, 0],
      ['SALES', 'beverage', 0, 499],
      ['SALES', 'food', 0, 3429 + 2000 + 899],
      ['DELIVERY_FEES', '', 0, 300],
      ['SALES_TAX', '', 0, 262 + 155 + 70],
      ['TIPS_PAYABLE', '', 0, 600],
    ]);
    // Debits 2455 + 4490 + 969 + 300 = 8214 = credits 499 + 6328 + 300 + 487 + 600.
    const total = (k: 'debitCents' | 'creditCents') =>
      entry?.lines.reduce((s, l) => s + l[k], 0) ?? 0;
    expect([total('debitCents'), total('creditCents')]).toEqual([8214, 8214]);
    const memo = (account: string) => entry?.lines.find((l) => l.account === account)?.memo;
    expect(memo('DISCOUNTS')).toBe('1 order'); // only A had a discount
    expect(memo('CARD_CLEARING')).toBe('1 card payment');
    expect(memo('TIPS_PAYABLE')).toBe('Card tips owed to staff (1 card payment)');
  });

  it('posts a later payment on the day it is paid, clearing what was unpaid', () => {
    expect(rows([change('C', sold(qc), sold(qc, 969))], cardPaid(969))).toEqual([
      ['CARD_CLEARING', '', 969, 0],
      ['UNPAID_ORDERS', '', 0, 969],
    ]);
  });

  it('reverses a paid order cancelled on a later day, keeping the money for a refund', () => {
    const qx = quote([line(1000)], 80);
    expect(rows([change('X', sold(qx, 1080), cancelled(1080))])).toEqual([
      ['SALES', 'food', 1000, 0],
      ['SALES_TAX', '', 80, 0],
      ['CUSTOMER_CREDITS', '', 0, 1080],
    ]);
  });

  // M6-T09: a card refund. paidCents is what the shop keeps (paid minus refunded).
  const refunded = (amount: number): MoneyPosting[] => [
    {
      account: 'CARD_CLEARING',
      cents: -amount,
      source: 'CARD_REFUNDED',
      transactionId: `t${String(++tx)}`,
    },
  ];
  it('posts a refund on an order that still counts as a refund given, owing nothing', () => {
    const qx = quote([line(1000)], 80);
    const kept = (paid: number, refundedCents: number): OrderMoneyState => ({
      ...sold(qx, paid),
      refundedCents,
    });
    // A $5 refund on a $10.80 order paid by card: the sale stands, nothing becomes unpaid.
    expect(rows([change('X', sold(qx, 1080), kept(580, 500))], refunded(500))).toEqual([
      ['CARD_CLEARING', '', 0, 500],
      ['REFUNDS', '', 500, 0],
    ]);
    // The rest the next day: still nothing owed.
    expect(rows([change('X', kept(580, 500), kept(0, 1080))], refunded(580))).toEqual([
      ['CARD_CLEARING', '', 0, 580],
      ['REFUNDS', '', 580, 0],
    ]);
    const entry = dailyJournal(
      '2026-11-09',
      [change('X', sold(qx, 1080), kept(0, 1080))],
      [...refunded(1080)],
    );
    expect(entry?.lines.find((l) => l.account === 'CARD_CLEARING')?.memo).toBe('1 card refund');
  });

  it('settles a cancelled order’s credit when its card is refunded', () => {
    const qx = quote([line(1000)], 80);
    const gone = (paid: number, refundedCents: number): OrderMoneyState => ({
      ...cancelled(paid),
      refundedCents,
    });
    expect(rows([change('X', cancelled(1080), gone(0, 1080))], refunded(1080))).toEqual([
      ['CARD_CLEARING', '', 0, 1080],
      ['CUSTOMER_CREDITS', '', 1080, 0],
    ]);
    // Refunded first, cancelled later: the sale and its refund both reverse, nothing left.
    const kept = { ...sold(qx, 0), refundedCents: 1080 };
    expect(rows([change('X', kept, gone(0, 1080))])).toEqual([
      ['REFUNDS', '', 0, 1080],
      ['SALES', 'food', 1000, 0],
      ['SALES_TAX', '', 80, 0],
    ]);
    // Partly refunded, then cancelled: what was kept becomes a credit.
    const part = { ...sold(qx, 780), refundedCents: 300 };
    expect(rows([change('X', part, gone(780, 300))])).toEqual([
      ['REFUNDS', '', 0, 300],
      ['SALES', 'food', 1000, 0],
      ['SALES_TAX', '', 80, 0],
      ['CUSTOMER_CREDITS', '', 0, 780],
    ]);
  });

  it('posts an edit after payment as the difference, owed until paid', () => {
    const paid = quote([line(1000)], 80);
    const more = quote([line(1000), line(500)], 120);
    expect(rows([change('E', sold(paid, 1080), sold(more, 1080))])).toEqual([
      ['UNPAID_ORDERS', '', 540, 0],
      ['SALES', 'food', 0, 500],
      ['SALES_TAX', '', 0, 40],
    ]);
  });

  it('keeps an overpaid order apart from an unpaid one (they never net)', () => {
    const qo = quote([line(1000)], 0);
    expect(
      rows(
        [change('O', none, sold(qo, 1100)), change('C', none, sold(qc))],
        [...cashPaid(600), ...cardPaid(500)],
      ),
    ).toEqual([
      ['CASH', '', 600, 0],
      ['CARD_CLEARING', '', 500, 0],
      ['UNPAID_ORDERS', '', 969, 0],
      ['SALES', 'food', 0, 1000 + 899],
      ['SALES_TAX', '', 0, 70],
      ['CUSTOMER_CREDITS', '', 0, 100],
    ]);
  });

  it('records tip payouts and count differences; moves between the shop’s own cash net out', () => {
    const t = (n: string) => `m${n}`;
    expect(
      rows(
        [],
        [
          { account: 'TIPS_PAYABLE', cents: 600, source: 'CARD_TIP_PAID', transactionId: t('1') },
          { account: 'CASH', cents: -600, source: 'CARD_TIP_PAID', transactionId: t('1') },
          { account: 'CASH', cents: -2000, source: 'BANK_ISSUED', transactionId: t('2') },
          { account: 'CASH', cents: 2000, source: 'BANK_ISSUED', transactionId: t('2') },
          {
            account: 'CASH_OVER_SHORT',
            cents: 100,
            source: 'CASH_VARIANCE',
            transactionId: t('3'),
          },
          { account: 'CASH', cents: -100, source: 'CASH_VARIANCE', transactionId: t('3') },
        ],
      ),
    ).toEqual([
      ['CASH', '', 0, 700],
      ['CASH_OVER_SHORT', '', 100, 0],
      ['TIPS_PAYABLE', '', 600, 0],
    ]);
  });

  it('marks sandbox card money apart from real money', () => {
    expect(
      rows(
        [change('T', none, sold(quote([line(1000)], 0), 1000))],
        [
          {
            account: 'CARD_CLEARING_TEST',
            cents: 1000,
            source: 'CARD_CAPTURED',
            transactionId: 'x',
          },
        ],
      ),
    ).toEqual([
      ['CARD_CLEARING_TEST', '', 1000, 0],
      ['SALES', 'food', 0, 1000],
    ]);
  });

  // ADR-0019: credit on a customer's file spent on an order, as the ledger posts it.
  function creditPaid(amount: number, source: MoneyPosting['source'] = 'CUSTOMER_CREDIT_RECORDED') {
    return [
      {
        account: 'CUSTOMER_CREDIT_REDEEMED',
        cents: amount,
        source,
        transactionId: `t${String(++tx)}`,
      } satisfies MoneyPosting,
    ];
  }
  it('posts credit a customer spent to its own account, apart from money and from overpayments', () => {
    // A: pizza 20.00 + tax 1.60 = 21.60, whole by credit. B: 10.00 + 0.80 = 10.80, 5.00 by
    // credit and 5.80 cash. D: 10.80 by credit, undone the same day: still owed.
    const qa2 = quote([line(2000)], 160),
      qx = quote([line(1000)], 80);
    const entry = dailyJournal(
      '2026-11-09',
      [
        change('A', none, sold(qa2, 2160)),
        change('B', none, sold(qx, 1080)),
        change('D', none, sold(qx, 0)),
      ],
      [
        ...creditPaid(2160),
        ...creditPaid(500),
        ...cashPaid(580),
        ...creditPaid(1080),
        ...creditPaid(-1080, 'TENDER_REVERSED'),
      ],
    );
    expect(
      entry?.lines.map((l) => [l.account, l.taxCategoryId ?? '', l.debitCents, l.creditCents]),
    ).toEqual([
      ['CASH', '', 580, 0],
      ['CUSTOMER_CREDIT_REDEEMED', '', 2160 + 500, 0],
      ['UNPAID_ORDERS', '', 1080, 0],
      ['SALES', 'food', 0, 4000],
      ['SALES_TAX', '', 0, 320],
    ]);
    // Debits 580 + 2660 + 1080 = 4320 = credits 4000 + 320. Nothing is "Customer credits".
    const total = (k: 'debitCents' | 'creditCents') =>
      entry?.lines.reduce((s, l) => s + l[k], 0) ?? 0;
    expect([total('debitCents'), total('creditCents')]).toEqual([4320, 4320]);
    expect(entry?.lines.find((l) => l.account === 'CUSTOMER_CREDIT_REDEEMED')?.memo).toBe(
      'Customer credit spent on orders, not money received (3 customer credit payments, 1 undone payment)',
    );
    expect(DEFAULT_JOURNAL_ACCOUNTS.CUSTOMER_CREDIT_REDEEMED).toBe('Customer credit redeemed');
    expect(DEFAULT_JOURNAL_ACCOUNTS.CUSTOMER_CREDITS).toBe('Customer credits (refund or review)');
    // Credit spent on an order since cancelled, put back the same day, leaves nothing.
    expect(
      rows(
        [change('E', none, cancelled(0))],
        [...creditPaid(1500), ...creditPaid(-1500, 'TENDER_REVERSED')],
      ),
    ).toBeNull();
  });

  it('has no entry for a day with no change, and refuses prices that do not add up', () => {
    expect(dailyJournal('2026-11-09', [change('D', none, none)], [])).toBeNull();
    const bad = quote([line(1000)], 80);
    bad.totalCents += 1;
    expect(() => dailyJournal('2026-11-09', [change('BAD', none, sold(bad))], [])).toThrow(
      JournalUnbalancedError,
    );
    expect(() => dailyJournal('2026-11-09', [change('BAD', none, sold(bad))], [])).toThrow(
      /Order BAD/,
    );
    // Money that does not belong to any order's change cannot balance: refused.
    expect(() => dailyJournal('2026-11-09', [], cardPaid(500))).toThrow(/does not balance/);
  });
});
