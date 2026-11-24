import { describe, expect, it } from 'vitest';
import type { OrderEventBody, OrderLineInput } from '@cassidys/contracts';
import {
  OrderEventError,
  applyOrderEvent,
  applyOrderEvents,
  initialOrderState,
  replayOrder,
} from '../src/orders/index';

const line = (lineId: string, itemId = 'pizza_cheese'): OrderLineInput => ({
  lineId,
  itemId,
  variantId: 'large',
  quantity: 1,
  modifiers: [],
});

const drafted: OrderEventBody = {
  type: 'OrderDrafted',
  channel: 'COUNTER',
  fulfillment: { type: 'PICKUP' },
  cart: { lines: [line('a')], couponCodes: [], declinedComplimentary: [] },
};

function fails(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OrderEventError);
    expect((error as OrderEventError).code).toBe(code);
    return;
  }
  throw new Error(`expected OrderEventError ${code}`);
}

describe('order reducer (M3-T01, ADR-0005)', () => {
  it('starts from OrderDrafted and nothing else', () => {
    const state = initialOrderState(drafted);
    expect(state.fulfillmentStatus).toBe('DRAFT');
    expect(state.cart.lines.map((l) => l.lineId)).toEqual(['a']);
    fails(() => initialOrderState({ type: 'LineVoided', lineId: 'a', reason: 'x' }), 'NOT_DRAFTED');
    fails(() => applyOrderEvent(state, drafted), 'ALREADY_DRAFTED');
    fails(
      () =>
        initialOrderState({
          ...drafted,
          cart: { lines: [line('a'), line('a')], couponCodes: [], declinedComplimentary: [] },
        }),
      'DUPLICATE_LINE',
    );
  });

  it('adds, changes and voids lines by id without mutating earlier states', () => {
    const s0 = initialOrderState(drafted);
    const s1 = applyOrderEvent(s0, { type: 'LineAdded', line: line('b', 'soda_can') });
    const s2 = applyOrderEvent(s1, {
      type: 'LineChanged',
      lineId: 'a',
      line: { ...line('a'), quantity: 3 },
    });
    const s3 = applyOrderEvent(s2, {
      type: 'LineVoided',
      lineId: 'b',
      reason: 'customer changed mind',
    });
    expect(s0.cart.lines).toHaveLength(1);
    expect(s1.cart.lines.map((l) => l.lineId)).toEqual(['a', 'b']);
    expect(s2.cart.lines[0]?.quantity).toBe(3);
    expect(s3.cart.lines.map((l) => l.lineId)).toEqual(['a']);
    fails(() => applyOrderEvent(s3, { type: 'LineAdded', line: line('a') }), 'DUPLICATE_LINE');
    fails(
      () => applyOrderEvent(s3, { type: 'LineVoided', lineId: 'zz', reason: 'r' }),
      'LINE_NOT_FOUND',
    );
    fails(
      () => applyOrderEvent(s3, { type: 'LineChanged', lineId: 'a', line: line('q') }),
      'LINE_ID_MISMATCH',
    );
  });

  it('puts the customer`s credit on, changes how much, and takes it off (ADR-0019)', () => {
    const s0 = initialOrderState(drafted);
    const s1 = applyOrderEvent(s0, {
      type: 'AdjustmentApplied',
      adjustment: { kind: 'CUSTOMER_CREDIT', credit: { cents: 1200 } },
    });
    expect(s1.cart.customerCredit).toEqual({ cents: 1200 });
    // Put on again: the new amount replaces the old one (there is one credit on an order).
    const s2 = applyOrderEvent(s1, {
      type: 'AdjustmentApplied',
      adjustment: { kind: 'CUSTOMER_CREDIT', credit: { cents: 500 } },
    });
    expect(s2.cart.customerCredit).toEqual({ cents: 500 });
    // It sits beside a coupon and a manual discount, and neither touches it.
    const s3 = applyOrderEvent(
      applyOrderEvent(s2, {
        type: 'AdjustmentApplied',
        adjustment: { kind: 'COUPON', code: 'SAVE5' },
      }),
      {
        type: 'AdjustmentApplied',
        adjustment: { kind: 'MANUAL', discount: { kind: 'AMOUNT', cents: 100, reason: 'late' } },
      },
    );
    expect(s3.cart.customerCredit).toEqual({ cents: 500 });
    const s4 = applyOrderEvent(s3, { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } });
    expect(s4.cart.customerCredit).toEqual({ cents: 500 });
    const s5 = applyOrderEvent(s4, {
      type: 'AdjustmentRemoved',
      adjustment: { kind: 'CUSTOMER_CREDIT' },
    });
    expect('customerCredit' in s5.cart).toBe(false);
    expect(s5.cart.couponCodes).toEqual(['SAVE5']);
    fails(
      () =>
        applyOrderEvent(s5, { type: 'AdjustmentRemoved', adjustment: { kind: 'CUSTOMER_CREDIT' } }),
      'NO_CUSTOMER_CREDIT',
    );
  });

  it('applies and removes coupons (case-insensitive) and the manual discount', () => {
    const s0 = initialOrderState(drafted);
    const s1 = applyOrderEvent(s0, {
      type: 'AdjustmentApplied',
      adjustment: { kind: 'COUPON', code: 'save5' },
    });
    expect(s1.cart.couponCodes).toEqual(['save5']);
    fails(
      () =>
        applyOrderEvent(s1, {
          type: 'AdjustmentApplied',
          adjustment: { kind: 'COUPON', code: 'SAVE5' },
        }),
      'COUPON_ALREADY_APPLIED',
    );
    const s2 = applyOrderEvent(s1, {
      type: 'AdjustmentApplied',
      adjustment: { kind: 'MANUAL', discount: { kind: 'PERCENT', bps: 1000, reason: 'late' } },
    });
    expect(s2.cart.manualDiscount).toEqual({ kind: 'PERCENT', bps: 1000, reason: 'late' });
    const s3 = applyOrderEvent(s2, { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } });
    expect(s3.cart.manualDiscount).toBeUndefined();
    expect('manualDiscount' in s3.cart).toBe(false);
    fails(
      () => applyOrderEvent(s3, { type: 'AdjustmentRemoved', adjustment: { kind: 'MANUAL' } }),
      'NO_MANUAL_DISCOUNT',
    );
    const s4 = applyOrderEvent(s3, {
      type: 'AdjustmentRemoved',
      adjustment: { kind: 'COUPON', code: 'SAVE5' },
    });
    expect(s4.cart.couponCodes).toEqual([]);
    fails(
      () =>
        applyOrderEvent(s4, {
          type: 'AdjustmentRemoved',
          adjustment: { kind: 'COUPON', code: 'SAVE5' },
        }),
      'COUPON_NOT_APPLIED',
    );
  });

  it('declines and restores a complimentary item without touching the lines', () => {
    const s0 = initialOrderState(drafted);
    const s1 = applyOrderEvent(s0, {
      type: 'ComplimentaryChanged',
      ruleId: 'ranch',
      declined: true,
    });
    expect(s1.cart.declinedComplimentary).toEqual(['ranch']);
    const s2 = applyOrderEvent(s1, {
      type: 'ComplimentaryChanged',
      ruleId: 'ranch',
      declined: true,
    });
    expect(s2.cart.declinedComplimentary).toEqual(['ranch']);
    const s3 = applyOrderEvent(s2, {
      type: 'ComplimentaryChanged',
      ruleId: 'ranch',
      declined: false,
    });
    expect(s3.cart.declinedComplimentary).toEqual([]);
    expect(s3.cart.lines).toEqual(s0.cart.lines);
  });

  it('sets fulfillment, submits a draft once, and refuses edits after cancel', () => {
    const s0 = initialOrderState(drafted);
    const s1 = applyOrderEvent(s0, {
      type: 'FulfillmentSet',
      fulfillment: { type: 'DELIVERY', deliveryZoneId: 'zone_a', note: 'gate code 1234' },
    });
    expect(s1.fulfillment.type).toBe('DELIVERY');
    const s2 = applyOrderEvent(s1, { type: 'OrderSubmitted' });
    expect(s2.fulfillmentStatus).toBe('ACCEPTED');
    fails(() => applyOrderEvent(s2, { type: 'OrderSubmitted' }), 'ILLEGAL_TRANSITION');
    // Accepted orders can still be edited (revisions after submit, §8.3).
    expect(applyOrderEvent(s2, { type: 'LineAdded', line: line('c') }).cart.lines).toHaveLength(2);
    const s3 = applyOrderEvent(s2, { type: 'OrderCancelled', reason: 'customer no-show' });
    expect(s3.fulfillmentStatus).toBe('CANCELLED');
    fails(() => applyOrderEvent(s3, { type: 'LineAdded', line: line('c') }), 'ORDER_CLOSED');
  });

  it('reports which event in a batch failed, and replay equals step-by-step', () => {
    const events: OrderEventBody[] = [
      { type: 'LineAdded', line: line('b') },
      { type: 'LineVoided', lineId: 'nope', reason: 'r' },
    ];
    try {
      applyOrderEvents(initialOrderState(drafted), events);
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(OrderEventError);
      expect((error as OrderEventError).eventIndex).toBe(1);
    }
    const stream: OrderEventBody[] = [
      drafted,
      { type: 'LineAdded', line: line('b') },
      { type: 'LineChanged', lineId: 'b', line: { ...line('b'), quantity: 2 } },
    ];
    const stepwise = stream.slice(1).reduce(applyOrderEvent, initialOrderState(drafted));
    expect(replayOrder(stream)).toEqual(stepwise);
    fails(() => replayOrder([]), 'NOT_DRAFTED');
  });
});
