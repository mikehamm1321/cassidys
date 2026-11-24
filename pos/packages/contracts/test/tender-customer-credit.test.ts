import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTION_LABELS,
  LedgerPostSchema,
  LedgerSourceSchema,
  MoneyAccountSchema,
  OrderEditEventSchema,
  OrderEventBodySchema,
  OrderTendersSchema,
  RecordCustomerCreditRequestSchema,
  RecordTenderRequestSchema,
  RecordedCustomerCreditResultSchema,
  RecordedTenderSchema,
  RefundTenderRequestSchema,
  CorrectTenderRequestSchema,
  UndoneTenderResultSchema,
  isOwnerOnlyAuditEntry,
} from '../src/index';

/**
 * ADR-0019 (owner, 2026-11-24: "Full payment"): the credit on a customer's file pays for an
 * order. A third recorded tender with its own request; the Cash-or-Credit choice that a
 * refund and a correction also name is not widened.
 */
const orderId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
const paymentId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0c';
const overrideId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0d';

describe('paying with customer credit: the request and its answer', () => {
  const pay = { orderId, expectedRevision: 3, amountCents: 1200, dueCents: 2402 };

  it('names the order, the revision, the amount and the balance the terminal showed', () => {
    expect(RecordCustomerCreditRequestSchema.parse(pay)).toEqual(pay);
    expect(RecordCustomerCreditRequestSchema.parse({ ...pay, overrideId })).toEqual({
      ...pay,
      overrideId,
    });
    // The whole balance, and one cent of it.
    expect(RecordCustomerCreditRequestSchema.safeParse({ ...pay, amountCents: 2402 }).success).toBe(
      true,
    );
    expect(RecordCustomerCreditRequestSchema.safeParse({ ...pay, amountCents: 1 }).success).toBe(
      true,
    );
  });

  it('refuses more than the balance, no balance, fractions, and anything it does not know', () => {
    const { dueCents: _due, ...withoutDue } = pay;
    for (const bad of [
      { ...pay, amountCents: 2403 },
      { ...pay, amountCents: 0 },
      { ...pay, amountCents: -1 },
      { ...pay, amountCents: 12.5 },
      { ...pay, amountCents: '1200' },
      { ...pay, dueCents: 0 },
      { ...pay, dueCents: 24.02 },
      withoutDue,
      { ...pay, expectedRevision: 0 },
      { ...pay, orderId: 'not-an-id' },
      { ...pay, overrideId: 'not-an-id' },
      // No kind to choose, no cash handed over, no tip, no customer named by the terminal.
      { ...pay, tender: 'CUSTOMER_CREDIT' },
      { ...pay, tenderedCents: 2000 },
      { ...pay, tipCents: 100 },
      { ...pay, customerId: orderId },
    ])
      expect(RecordCustomerCreditRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
  });

  it('the answer says what is left on the order and on the file, in whole cents', () => {
    const saved = {
      paymentId,
      orderId,
      orderRevision: 4,
      amountCents: 1200,
      remainingCents: 1202,
      balanceCents: 0,
    };
    expect(RecordedCustomerCreditResultSchema.parse(saved)).toEqual(saved);
    for (const bad of [
      { ...saved, balanceCents: -1 },
      { ...saved, balanceCents: 0.5 },
      { ...saved, remainingCents: -1 },
      { ...saved, amountCents: 0 },
      { ...saved, tender: 'CREDIT' },
      { ...saved, changeCents: 0 },
    ])
      expect(RecordedCustomerCreditResultSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
  });
});

describe('customer credit is never a Cash-or-Credit choice', () => {
  it('the recorded tender that a payment, a refund and a correction name stays Cash or Credit', () => {
    expect(RecordedTenderSchema.options).toEqual(['CASH', 'CREDIT']);
    expect(
      RecordTenderRequestSchema.safeParse({
        orderId,
        expectedRevision: 1,
        tender: 'CUSTOMER_CREDIT',
        amountCents: 1000,
      }).success,
    ).toBe(false);
    expect(
      CorrectTenderRequestSchema.safeParse({
        orderId,
        paymentId,
        expectedRevision: 3,
        tender: 'CUSTOMER_CREDIT',
        reason: 'wrong button',
      }).success,
    ).toBe(false);
    // A refund names no tender at all: the hub works it out from the payment.
    expect(
      RefundTenderRequestSchema.safeParse({
        orderId,
        paymentId,
        expectedRevision: 3,
        amountCents: 100,
        reason: 'complaint',
        tender: 'CUSTOMER_CREDIT',
      }).success,
    ).toBe(false);
  });

  it("an order's payment list shows it as its own kind", () => {
    const row = {
      paymentId,
      tender: 'CUSTOMER_CREDIT',
      amountCents: 1200,
      recordedAt: '2026-11-24T19:00:00.000Z',
      recordedBy: 'Sam',
      undone: false,
      canUndo: true,
      undoReasons: ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'],
    };
    const list = OrderTendersSchema.parse({ payments: [row], dueCents: 1202, orderRevision: 4 });
    expect(list.payments[0]).toMatchObject({
      tender: 'CUSTOMER_CREDIT',
      originalTender: 'CUSTOMER_CREDIT',
      canRefund: false,
      refundedCents: 0,
    });
    expect(
      OrderTendersSchema.safeParse({
        payments: [{ ...row, tender: 'GIFT_CARD' }],
        dueCents: 0,
        orderRevision: 4,
      }).success,
    ).toBe(false);
  });

  it('an undo answers with the kind it took back', () => {
    const undone = {
      reversalId: overrideId,
      paymentId,
      orderId,
      orderRevision: 5,
      tender: 'CUSTOMER_CREDIT',
      amountCents: 1200,
    };
    expect(UndoneTenderResultSchema.parse(undone)).toEqual(undone);
    expect(UndoneTenderResultSchema.parse({ ...undone, tender: 'CASH' }).tender).toBe('CASH');
    expect(UndoneTenderResultSchema.safeParse({ ...undone, tender: 'CARD_READER' }).success).toBe(
      false,
    );
  });
});

describe('the order event, the books and the audit label', () => {
  const event = {
    type: 'OrderCustomerCreditRecorded',
    paymentId,
    amountCents: 1200,
    capturedCents: 1200,
    totalCents: 2402,
  };

  it('OrderCustomerCreditRecorded is shaped as a recorded card payment and is internal only', () => {
    expect(OrderEventBodySchema.parse(event)).toEqual(event);
    expect(OrderEditEventSchema.safeParse(event).success).toBe(false);
    for (const bad of [
      { ...event, amountCents: 0 },
      { ...event, capturedCents: 1199 },
      { ...event, capturedCents: 2403 },
      { ...event, customerId: orderId },
      { ...event, tipCents: 0 },
    ])
      expect(OrderEventBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('redeemed credit has its own shop-level account and its own journal source', () => {
    expect(MoneyAccountSchema.parse({ kind: 'CUSTOMER_CREDIT_REDEEMED' })).toEqual({
      kind: 'CUSTOMER_CREDIT_REDEEMED',
    });
    expect(
      MoneyAccountSchema.safeParse({ kind: 'CUSTOMER_CREDIT_REDEEMED', shiftId: orderId }).success,
    ).toBe(false);
    expect(LedgerSourceSchema.options).toContain('CUSTOMER_CREDIT_RECORDED');
    expect(
      LedgerPostSchema.safeParse({
        sourceType: 'CUSTOMER_CREDIT_RECORDED',
        sourceId: paymentId,
        reason: 'Paid with customer credit',
        postings: [
          { account: { kind: 'CUSTOMER_CREDIT_REDEEMED' }, deltaCents: 1200 },
          { account: { kind: 'ORDER_CLEARING' }, deltaCents: -1200 },
        ],
      }).success,
    ).toBe(true);
  });

  it('the audit action has a plain label, and managers may read it', () => {
    expect(AUDIT_ACTION_LABELS['CUSTOMER_CREDIT_USED']).toBe('Customer credit used to pay');
    expect(isOwnerOnlyAuditEntry('CUSTOMER_CREDIT_USED', 'payment')).toBe(false);
  });
});
