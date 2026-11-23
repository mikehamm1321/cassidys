import { describe, expect, it } from 'vitest';
import type { MenuDocument } from '@cassidys/contracts';
import {
  DEFAULT_DELIVERY_FEE_CENTS,
  DEFAULT_DELIVERY_MINIMUM_CENTS,
  newShape,
} from '../src/model/deliveryArea';

// Owner, 2026-11-14: "only for delivery $7 fee". Owner, 2026-11-23 (Q-06): "Minimum
// delivery is $25."
type Delivery = MenuDocument['delivery'];

describe('the fee a new delivery shape starts with', () => {
  it('is $7.00 when there is no zone yet, with the $25.00 minimum', () => {
    const delivery: Delivery = { zones: [], feeTaxable: true };
    expect(DEFAULT_DELIVERY_FEE_CENTS).toBe(700);
    expect(DEFAULT_DELIVERY_MINIMUM_CENTS).toBe(2500);
    expect(newShape(delivery, 'DELIVERY', [])).toMatchObject({
      feeCents: 700,
      minimumSubtotalCents: 2500,
    });
  });

  it('is still the first zone’s fee and minimum when there is one', () => {
    const delivery: Delivery = {
      feeTaxable: false,
      zones: [
        {
          id: 'town',
          name: 'Town',
          feeCents: 450,
          minimumSubtotalCents: 1500,
          shape: { kind: 'RADIUS_MILES', miles: 2, center: { latitude: 36.9, longitude: -121.7 } },
          active: true,
        },
      ],
    };
    expect(newShape(delivery, 'DELIVERY', [])).toMatchObject({
      feeCents: 450,
      minimumSubtotalCents: 1500,
    });
  });

  it('charges nothing for a no-delivery shape', () => {
    const delivery: Delivery = { zones: [], feeTaxable: false };
    expect(newShape(delivery, 'NO_DELIVERY', [])).toMatchObject({
      feeCents: 0,
      minimumSubtotalCents: 0,
    });
  });
});
