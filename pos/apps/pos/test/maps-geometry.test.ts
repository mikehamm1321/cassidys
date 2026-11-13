import { expect, it } from 'vitest';
import { circleRing, noDeliveryShapes, zoneShapes } from '../src/maps/geometry';
import type { DeliveryZone, NoDeliveryArea } from '../src/maps/types';

// Worked by hand: 1 mile on a 3958.8-mile sphere is 1 / 3958.8 rad = 0.0144729 degrees.
const ONE_MILE_DEGREES = 0.0144729;

it('draws a radius zone as a closed 64-point ring at that distance', () => {
  const ring = circleRing({ latitude: 0, longitude: 0 }, 1);
  expect(ring).toHaveLength(65);
  expect(ring[64]).toEqual(ring[0]);
  // Due north, then due east (point 16 of 64 is a quarter turn).
  expect(ring[0]?.[0]).toBeCloseTo(0, 9);
  expect(ring[0]?.[1]).toBeCloseTo(ONE_MILE_DEGREES, 6);
  expect(ring[16]?.[0]).toBeCloseTo(ONE_MILE_DEGREES, 6);
  expect(ring[16]?.[1]).toBeCloseTo(0, 9);
  expect(ring[32]?.[1]).toBeCloseTo(-ONE_MILE_DEGREES, 6);
});

it('widens the ring in longitude away from the equator', () => {
  // At 60 degrees north a degree of longitude is half as long: twice the degrees east.
  const ring = circleRing({ latitude: 60, longitude: 10 }, 1);
  expect((ring[16]?.[0] ?? 0) - 10).toBeCloseTo(2 * ONE_MILE_DEGREES, 4);
});

it('draws only active zones that have geometry, closing open polygons', () => {
  const base = { feeCents: 0, minimumSubtotalCents: 0, active: true };
  const zones: DeliveryZone[] = [
    {
      ...base,
      id: 'r',
      name: 'R',
      shape: { kind: 'RADIUS_MILES', miles: 2, center: { latitude: 1, longitude: 2 } },
    },
    { ...base, id: 'nc', name: 'No centre', shape: { kind: 'RADIUS_MILES', miles: 2 } },
    {
      ...base,
      id: 'p',
      name: 'P',
      shape: {
        kind: 'POLYGON',
        points: [
          [0, 0],
          [1, 0],
          [1, 1],
        ],
      },
    },
    {
      ...base,
      id: 'closed',
      name: 'Closed',
      shape: {
        kind: 'POLYGON',
        points: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0],
        ],
      },
    },
    { ...base, id: 'z', name: 'Z', shape: { kind: 'ZIP_CODES', zips: ['95000'], country: 'US' } },
    { ...base, id: 'd', name: 'D', shape: { kind: 'DESCRIPTION', text: 'Town' } },
    { ...base, id: 'none', name: 'None' },
    {
      ...base,
      active: false,
      id: 'off',
      name: 'Off',
      shape: {
        kind: 'POLYGON',
        points: [
          [0, 0],
          [1, 0],
          [1, 1],
        ],
      },
    },
  ];
  const shapes = zoneShapes(zones);
  expect(shapes.map((s) => s.id)).toEqual(['r', 'p', 'closed']);
  expect(shapes[1]?.ring).toEqual([
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ]);
  expect(shapes[2]?.ring).toHaveLength(4);
});

it('draws only the active no-delivery shapes, closing open polygons', () => {
  const areas: NoDeliveryArea[] = [
    {
      id: 'creek',
      name: 'Creek pocket',
      active: true,
      points: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    },
    {
      id: 'closed',
      name: 'Already closed',
      active: true,
      points: [
        [2, 2],
        [3, 2],
        [3, 3],
        [2, 2],
      ],
    },
    {
      id: 'off',
      name: 'Switched off',
      active: false,
      points: [
        [5, 5],
        [6, 5],
        [6, 6],
      ],
    },
  ];
  expect(noDeliveryShapes(areas)).toEqual([
    {
      id: 'creek',
      name: 'Creek pocket',
      ring: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    },
    {
      id: 'closed',
      name: 'Already closed',
      ring: [
        [2, 2],
        [3, 2],
        [3, 3],
        [2, 2],
      ],
    },
  ]);
  expect(noDeliveryShapes([])).toEqual([]);
});
