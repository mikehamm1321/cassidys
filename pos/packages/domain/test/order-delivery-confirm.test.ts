import { describe, expect, it } from 'vitest';
import { OrderEditEventSchema, OrderEventBodySchema } from '@cassidys/contracts';
import { CART_EVENT_TYPES, OrderEventError, replayOrder } from '../src/orders';

/**
 * Owner's note 9 (2026-11-25): staff look at the map and confirm an address the hub could not
 * check. The event says only which reason was overridden: no coordinates, ever (ADR-0016).
 */
const addressId = '22222222-2222-4222-8222-222222222222';
const drafted = OrderEventBodySchema.parse({
  type: 'OrderDrafted',
  channel: 'COUNTER',
  fulfillment: { type: 'DELIVERY' },
  cart: { lines: [], couponCodes: [] },
});
const assigned = (id = addressId, version = 1) =>
  OrderEventBodySchema.parse({
    type: 'CustomerAssigned',
    customer: {
      customerId: '11111111-1111-4111-8111-111111111111',
      customerVersion: version,
      name: 'Synthetic',
      flags: [],
      address: {
        id,
        label: 'Home',
        line1: '100 Synthetic Street',
        city: 'Testville',
        region: 'CA',
        postalCode: '95076',
        country: 'US',
        primary: true,
      },
    },
  });
const resolved = (eligibility: object) =>
  OrderEventBodySchema.parse({
    type: 'DeliveryZoneResolved',
    delivery: {
      menuVersionId: '33333333-3333-4333-8333-333333333333',
      checkedAt: '2026-11-25T20:00:00Z',
      eligibility,
      location: null,
      notices: [],
      customerId: '11111111-1111-4111-8111-111111111111',
      customerVersion: 1,
      addressId,
    },
  });
const confirm = (reason = 'LOCATION_UNRESOLVED') =>
  OrderEditEventSchema.parse({ type: 'DeliveryAreaConfirmed', reason });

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

describe('DeliveryAreaConfirmed (note 9)', () => {
  it('is a terminal edit that carries the overridden reason and nothing else', () => {
    expect(confirm().type).toBe('DeliveryAreaConfirmed');
    expect(
      OrderEditEventSchema.safeParse({
        type: 'DeliveryAreaConfirmed',
        reason: 'LOCATION_UNRESOLVED',
        coordinates: { latitude: 1, longitude: 1 },
      }).success,
    ).toBe(false);
    // Only a "could not check" reason can be overridden.
    for (const reason of ['NO_DELIVERY', 'ZONE_CONFIGURATION', 'CUSTOMER_REQUIRED'])
      expect(
        OrderEditEventSchema.safeParse({ type: 'DeliveryAreaConfirmed', reason }).success,
      ).toBe(false);
    // The hub prices again after it: the zone's fee comes on.
    expect(CART_EVENT_TYPES.has('DeliveryAreaConfirmed')).toBe(true);
  });

  it('records the confirmation for the address the hub could not check', () => {
    const state = replayOrder([
      drafted,
      assigned(),
      resolved({ status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED', confirmable: true }),
      confirm(),
    ]);
    expect(state.delivery?.staffConfirmation).toEqual({
      reason: 'LOCATION_UNRESOLVED',
      addressId,
      customerVersion: 1,
    });
  });

  it('is refused when the hub placed the address outside, or when it cannot be confirmed', () => {
    fails(
      () => replayOrder([drafted, assigned(), resolved({ status: 'OUTSIDE' }), confirm()]),
      'DELIVERY_NOT_CONFIRMABLE',
    );
    // Several zones or a no-delivery shape: the hub does not offer it.
    fails(
      () =>
        replayOrder([
          drafted,
          assigned(),
          resolved({ status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED' }),
          confirm(),
        ]),
      'DELIVERY_NOT_CONFIRMABLE',
    );
    // A stale screen: the hub's reason is no longer the one the cashier saw.
    fails(
      () =>
        replayOrder([
          drafted,
          assigned(),
          resolved({ status: 'BLOCKED', reason: 'IMPRECISE_LOCATION', confirmable: true }),
          confirm('LOCATION_UNRESOLVED'),
        ]),
      'DELIVERY_NOT_CONFIRMABLE',
    );
    // No delivery check on the order at all.
    fails(() => replayOrder([drafted, assigned(), confirm()]), 'DELIVERY_NOT_CONFIRMABLE');
  });

  it('changes nothing when sent again for the same address', () => {
    const once = replayOrder([
      drafted,
      assigned(),
      resolved({ status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED', confirmable: true }),
      confirm(),
    ]);
    const twice = replayOrder([
      drafted,
      assigned(),
      resolved({ status: 'BLOCKED', reason: 'LOCATION_UNRESOLVED', confirmable: true }),
      confirm(),
      confirm(),
    ]);
    expect(twice).toEqual(once);
  });
});
