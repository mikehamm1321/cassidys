import { describe, expect, it } from 'vitest';
import type { CartLine, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { localFromSnapshot } from '../src/sync';
import { reappliesAfterConflict } from '../src/sync/orderClient';
import { draftSnapshot } from './fake-hub';

/** Owner note 7: which refused cart changes go to the reloaded order once more by themselves. */
const bread: CartLine & { lineId: string } = {
  lineId: 'l-bread',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};
const wings: CartLine = {
  lineId: 'l-wings',
  itemId: 'wings_10',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

function order(
  lines: CartLine[],
  revision = 1,
  change: Partial<Pick<OrderSnapshot, 'fulfillmentStatus' | 'paymentStatus'>> = {},
) {
  const base = draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;
  return localFromSnapshot({ ...base, ...change, cart: { ...base.cart, lines } });
}

const added: OrderEditEvent = { type: 'LineAdded', line: bread };

describe('reappliesAfterConflict', () => {
  it('adds a new line again to an order another terminal changed', () => {
    expect(reappliesAfterConflict(order([]), order([wings], 2), [added])).toBe(true);
  });

  it('does not add a line the reloaded order already has', () => {
    expect(reappliesAfterConflict(order([]), order([bread], 2), [added])).toBe(false);
  });

  it('changes or removes a line again only while it is there as the cashier saw it', () => {
    const more: OrderEditEvent = {
      type: 'LineChanged',
      lineId: 'l-bread',
      line: { ...bread, quantity: 2 },
    };
    const off: OrderEditEvent = { type: 'LineVoided', lineId: 'l-bread', reason: 'removed' };
    const before = order([bread]);
    for (const event of [more, off]) {
      expect(reappliesAfterConflict(before, order([bread, wings], 2), [event])).toBe(true);
      // Removed on another terminal.
      expect(reappliesAfterConflict(before, order([wings], 2), [event])).toBe(false);
      // Changed on another terminal: their change stands.
      expect(reappliesAfterConflict(before, order([{ ...bread, quantity: 3 }], 2), [event])).toBe(
        false,
      );
    }
  });

  it('never for a change that is not a cart line, nor a mix of both', () => {
    const delivery: OrderEditEvent = { type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } };
    const coupon: OrderEditEvent = {
      type: 'AdjustmentApplied',
      adjustment: { kind: 'COUPON', code: 'TWOFER' },
    };
    for (const events of [[delivery], [coupon], [added, delivery]]) {
      expect(reappliesAfterConflict(order([]), order([], 2), events)).toBe(false);
    }
    expect(reappliesAfterConflict(order([]), order([], 2), [])).toBe(false);
  });

  it('not when the order was sent, paid or cancelled meanwhile', () => {
    for (const change of [
      { fulfillmentStatus: 'ACCEPTED' },
      { fulfillmentStatus: 'CANCELLED' },
      { paymentStatus: 'PAID' },
    ] as const) {
      expect(reappliesAfterConflict(order([]), order([], 2, change), [added])).toBe(false);
    }
  });
});
