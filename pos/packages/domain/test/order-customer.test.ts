import { describe, expect, it } from 'vitest';
import type { OrderEventBody } from '@cassidys/contracts';
import { applyOrderEvent, initialOrderState, replayOrder } from '../src/orders';
const drafted: OrderEventBody = {
  type: 'OrderDrafted',
  channel: 'COUNTER',
  fulfillment: { type: 'PICKUP' },
  cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
};
describe('customer order events', () => {
  it('replays a resolved customer snapshot and explicit removal without changing the cart', () => {
    const customer = {
      customerId: '11111111-1111-4111-8111-111111111111',
      customerVersion: 1,
      name: 'Synthetic',
      flags: [],
    };
    const assigned: OrderEventBody = { type: 'CustomerAssigned', customer };
    const state = replayOrder([drafted, assigned]);
    expect(state.customer).toEqual(customer);
    expect(state.cart).toEqual(drafted.cart);
    expect(
      applyOrderEvent(state, { type: 'CustomerAssigned', customer: null }).customer,
    ).toBeNull();
  });
  it('refuses to persist unresolved client selection as an order state', () => {
    expect(() =>
      applyOrderEvent(initialOrderState(drafted), { type: 'CustomerSelected', selection: null }),
    ).toThrow('resolved by the hub');
  });
  // Q-94: a typed name and phone are not a customer until the hub has found or made the file.
  it('refuses a customer typed at a terminal: the hub resolves it, the reducer never stores it', () => {
    expect(() =>
      applyOrderEvent(initialOrderState(drafted), {
        type: 'CustomerTyped',
        name: 'Riley Example',
        phone: '8315550177',
      }),
    ).toThrow('resolved by the hub');
  });
});
