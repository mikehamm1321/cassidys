import { describe, expect, it } from 'vitest';
import { OrderEditEventSchema, OrderEventBodySchema } from '@cassidys/contracts';
import { applyOrderEvent, initialOrderState } from '../src/orders';

/**
 * M6-T06 / M6-T06b (ADR-0014): payments staff record (a card charged on the shop's own
 * terminal) and their undo. Internal events only: no client can send them as an edit.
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
const recorded = {
  type: 'OrderExternalCardRecorded' as const,
  paymentId: '00000000-0000-4000-8000-000000000001',
  amountCents: 2189,
  capturedCents: 2189,
  totalCents: 2189,
};
const reversed = {
  type: 'OrderPaymentReversed' as const,
  paymentId: recorded.paymentId,
  reversalId: '00000000-0000-4000-8000-000000000002',
  amountCents: 2189,
  capturedCents: 0,
  totalCents: 2189,
};

describe('recorded card payments and their undo', () => {
  it('a card charged on the shop terminal pays the order like any capture', () => {
    expect(OrderEventBodySchema.safeParse(recorded).success).toBe(true);
    expect(OrderEditEventSchema.safeParse(recorded).success).toBe(false);
    expect(applyOrderEvent(base, recorded)).toMatchObject({
      paymentStatus: 'PAID',
      fulfillmentStatus: 'READY',
    });
    for (const fulfillmentStatus of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const)
      expect(() => applyOrderEvent({ ...base, fulfillmentStatus }, recorded)).toThrow(
        /cannot receive a payment/,
      );
    expect(() => applyOrderEvent({ ...base, paymentStatus: 'PAID' }, recorded)).toThrow();
  });

  it('an undo makes the order owe again, without touching fulfillment', () => {
    expect(OrderEventBodySchema.safeParse(reversed).success).toBe(true);
    expect(OrderEditEventSchema.safeParse(reversed).success).toBe(false);
    const paid = applyOrderEvent(base, recorded);
    expect(applyOrderEvent(paid, reversed)).toMatchObject({
      paymentStatus: 'UNPAID',
      fulfillmentStatus: 'READY',
    });
    // Something else is still paid on the order: partly paid.
    expect(
      applyOrderEvent(paid, { ...reversed, amountCents: 1000, capturedCents: 1189 }),
    ).toMatchObject({ paymentStatus: 'PARTIALLY_PAID' });
    // A cancelled order gives the money back the same way.
    expect(applyOrderEvent({ ...paid, fulfillmentStatus: 'CANCELLED' }, reversed)).toMatchObject({
      paymentStatus: 'UNPAID',
      fulfillmentStatus: 'CANCELLED',
    });
  });

  it('nothing to undo on an unpaid, refunded, draft or completed order', () => {
    const paid = applyOrderEvent(base, recorded);
    for (const paymentStatus of ['UNPAID', 'REFUNDED', 'PARTIALLY_REFUNDED', 'COMPED'] as const)
      expect(() => applyOrderEvent({ ...paid, paymentStatus }, reversed), paymentStatus).toThrow(
        /no recorded payment to undo/,
      );
    for (const fulfillmentStatus of ['DRAFT', 'COMPLETED'] as const)
      expect(
        () => applyOrderEvent({ ...paid, fulfillmentStatus }, reversed),
        fulfillmentStatus,
      ).toThrow(/no recorded payment to undo/);
  });

  it('an undo always leaves a balance due', () => {
    expect(OrderEventBodySchema.safeParse({ ...reversed, capturedCents: 2189 }).success).toBe(
      false,
    );
    expect(OrderEventBodySchema.safeParse({ ...reversed, amountCents: 0 }).success).toBe(false);
  });
});
