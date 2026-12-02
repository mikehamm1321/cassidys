import { describe, expect, it } from 'vitest';
import { OrderEditEventSchema } from '@cassidys/contracts';
import { applyOrderEvent, initialOrderState, replayOrder } from '../src/orders';
const cart = {
  lines: [
    { lineId: 'repeat-1', itemId: 'pizza_cheese', variantId: 'large', quantity: 2, modifiers: [] },
  ],
  couponCodes: [],
  declinedComplimentary: [],
};
const empty = {
  type: 'OrderDrafted' as const,
  channel: 'COUNTER' as const,
  fulfillment: { type: 'PICKUP' as const },
  cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
};
const event = () =>
  OrderEditEventSchema.parse({
    type: 'PreviousOrderRepeated',
    sourceOrderId: '11111111-1111-4111-8111-111111111111',
    sourceRevision: 3,
    menuVersionId: '22222222-2222-4222-8222-222222222222',
    previewHash: 'a'.repeat(64),
    cart,
  });
describe('repeat order event', () => {
  it('replays reviewed selections without changing fulfillment or payment status', () => {
    const state = replayOrder([empty, event()]);
    expect(state.cart).toEqual(cart);
    expect(state.fulfillment).toEqual(empty.fulfillment);
    expect(state.fulfillmentStatus).toBe('DRAFT');
    expect(state.paymentStatus).toBe('UNPAID');
  });
  it('refuses nonempty or submitted targets', () => {
    expect(() => applyOrderEvent(initialOrderState({ ...empty, cart }), event())).toThrow(
      /empty draft/i,
    );
    expect(() =>
      applyOrderEvent({ ...initialOrderState(empty), fulfillmentStatus: 'ACCEPTED' }, event()),
    ).toThrow(/empty draft/i);
  });
});
