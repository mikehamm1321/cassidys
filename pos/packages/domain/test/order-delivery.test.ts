import { expect, it } from 'vitest';
import { OrderEventBodySchema, OrderEditEventSchema } from '@cassidys/contracts';
import { replayOrder } from '../src/orders';

it('replays internal zone resolution and clearance, but excludes it from client edits', () => {
  const drafted = OrderEventBodySchema.parse({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: { type: 'DELIVERY' },
    cart: { lines: [], couponCodes: [] },
  });
  const event = {
    type: 'DeliveryZoneResolved',
    delivery: {
      menuVersionId: '11111111-1111-4111-8111-111111111111',
      checkedAt: '2026-11-08T20:00:00Z',
      eligibility: {
        status: 'MATCH',
        zoneId: 'synthetic',
        zoneName: 'Synthetic',
        feeCents: 300,
        minimumSubtotalCents: 0,
      },
      location: null,
      notices: [],
    },
  };
  expect(OrderEditEventSchema.safeParse(event).success).toBe(false);
  const resolved = OrderEventBodySchema.parse(event);
  const state = replayOrder([drafted, resolved]);
  expect(state.fulfillment.deliveryZoneId).toBe('synthetic');
  const cleared = OrderEventBodySchema.parse({ type: 'DeliveryZoneResolved', delivery: null });
  expect(replayOrder([drafted, resolved, cleared]).fulfillment.deliveryZoneId).toBeUndefined();
});
