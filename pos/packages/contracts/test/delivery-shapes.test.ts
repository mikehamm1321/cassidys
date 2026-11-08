import { describe, expect, it } from 'vitest';
import { DeliveryZoneSchema } from '../src';
const zone = (shape: unknown) => ({ id: 'test', name: 'Synthetic', feeCents: 300, shape });
describe('delivery shape contracts', () => {
  it('retains configured radius centers while keeping old uncentered shapes readable', () => {
    expect(
      DeliveryZoneSchema.parse(
        zone({ kind: 'RADIUS_MILES', miles: 3, center: { latitude: 36.9, longitude: -121.7 } }),
      ).shape,
    ).toEqual({ kind: 'RADIUS_MILES', miles: 3, center: { latitude: 36.9, longitude: -121.7 } });
    expect(DeliveryZoneSchema.safeParse(zone({ kind: 'RADIUS_MILES', miles: 3 })).success).toBe(
      true,
    );
  });
  it.each([
    { kind: 'RADIUS_MILES', miles: 3, center: { latitude: 91, longitude: 0 } },
    {
      kind: 'POLYGON',
      points: [
        [181, 0],
        [0, 0],
        [0, 1],
      ],
    },
    {
      kind: 'POLYGON',
      points: [
        [0, 91],
        [0, 0],
        [1, 1],
      ],
    },
    { kind: 'POLYGON', points: Array.from({ length: 129 }, () => [0, 0]) },
    { kind: 'ZIP_CODES', country: 'USA', zips: ['95076'] },
  ])('rejects invalid or unbounded shape data', (shape) => {
    expect(DeliveryZoneSchema.safeParse(zone(shape)).success).toBe(false);
  });
});
