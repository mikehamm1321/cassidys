import { describe, expect, it } from 'vitest';
import { applyOrderEvent, applyOrderEvents, initialOrderState } from '../src/orders';

/**
 * ADR-0019 (owner, 2026-11-24): credit on the customer's file pays for an order like any
 * other payment: PAID when the payments reach the total, PARTIALLY_PAID before. An order paid
 * in full by credit is PAID, never COMPED.
 */
const base = {
  ...initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
  }),
  fulfillmentStatus: 'READY' as const,
};
const byCredit = {
  type: 'OrderCustomerCreditRecorded' as const,
  paymentId: '00000000-0000-4000-8000-000000000001',
  amountCents: 2402,
  capturedCents: 2402,
  totalCents: 2402,
};

describe('an order paid with customer credit', () => {
  it('is PAID when the credit covers the whole total, and fulfillment is untouched', () => {
    expect(applyOrderEvent(base, byCredit)).toMatchObject({
      paymentStatus: 'PAID',
      fulfillmentStatus: 'READY',
    });
  });

  it('is PARTIALLY_PAID by a part, down to one cent, then PAID by the rest in cash or by card', () => {
    const part = applyOrderEvent(base, { ...byCredit, amountCents: 1200, capturedCents: 1200 });
    expect(part.paymentStatus).toBe('PARTIALLY_PAID');
    expect(
      applyOrderEvent(base, { ...byCredit, amountCents: 1, capturedCents: 1 }).paymentStatus,
    ).toBe('PARTIALLY_PAID');
    const rest = {
      paymentId: '00000000-0000-4000-8000-000000000002',
      amountCents: 1202,
      capturedCents: 2402,
      totalCents: 2402,
    };
    expect(applyOrderEvent(part, { type: 'OrderCashCaptured', ...rest }).paymentStatus).toBe(
      'PAID',
    );
    expect(
      applyOrderEvent(part, { type: 'OrderExternalCardRecorded', ...rest }).paymentStatus,
    ).toBe('PAID');
    // Credit as the second part, after cash.
    expect(
      applyOrderEvents(base, [
        { type: 'OrderCashCaptured', ...rest, capturedCents: 1202 },
        { ...byCredit, amountCents: 1200 },
      ]).paymentStatus,
    ).toBe('PAID');
  });

  it('is refused on a draft, a cancelled, a completed or an already-paid order', () => {
    for (const fulfillmentStatus of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const)
      expect(
        () => applyOrderEvent({ ...base, fulfillmentStatus }, byCredit),
        fulfillmentStatus,
      ).toThrow(/cannot receive a payment/);
    for (const paymentStatus of ['PAID', 'COMPED', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const)
      expect(() => applyOrderEvent({ ...base, paymentStatus }, byCredit), paymentStatus).toThrow(
        /cannot receive a payment/,
      );
  });

  it('owes the amount again when the payment is taken back', () => {
    const paid = applyOrderEvent(base, byCredit);
    const reversed = {
      type: 'OrderPaymentReversed' as const,
      paymentId: byCredit.paymentId,
      reversalId: '00000000-0000-4000-8000-000000000003',
      amountCents: 2402,
      capturedCents: 0,
      totalCents: 2402,
    };
    expect(applyOrderEvent(paid, reversed).paymentStatus).toBe('UNPAID');
    expect(applyOrderEvent({ ...paid, fulfillmentStatus: 'CANCELLED' }, reversed)).toMatchObject({
      paymentStatus: 'UNPAID',
      fulfillmentStatus: 'CANCELLED',
    });
  });
});
