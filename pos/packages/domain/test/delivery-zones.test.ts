import { describe, expect, it } from 'vitest';
import { DeliverySchema, type MenuDocument } from '@cassidys/contracts';
import { matchDeliveryZones } from '../src/delivery/zones';

type Delivery = MenuDocument['delivery'];
const delivery = (shape: unknown, extra: Record<string, unknown> = {}): Delivery =>
  DeliverySchema.parse({
    zones: [
      {
        id: 'synthetic',
        name: 'Synthetic zone',
        feeCents: 300,
        minimumSubtotalCents: 1500,
        shape,
        ...extra,
      },
    ],
  });
const at = (longitude: number, latitude: number) => ({ coordinates: { longitude, latitude } });
const square = {
  kind: 'POLYGON',
  points: [
    [0, 0],
    [2, 0],
    [2, 2],
    [0, 2],
  ],
};
describe('delivery zone matching (synthetic geometry)', () => {
  it('includes the radius boundary and respects longitude convergence at high latitude', () => {
    const equator = delivery({
      kind: 'RADIUS_MILES',
      miles: 69.09341957563635,
      center: { latitude: 0, longitude: 0 },
    });
    expect(matchDeliveryZones(equator, at(1, 0)).status).toBe('MATCH');
    expect(matchDeliveryZones(equator, at(1.000001, 0)).status).toBe('OUTSIDE');
    const north = delivery({
      kind: 'RADIUS_MILES',
      miles: 1,
      center: { latitude: 60, longitude: -120 },
    });
    expect(matchDeliveryZones(north, at(-119.98, 60)).status).toBe('MATCH');
    expect(matchDeliveryZones(north, at(-120, 60.02)).status).toBe('OUTSIDE');
  });
  it.each([
    [
      [0, 0],
      [3, 0],
      [0, 2],
      [2, 2],
    ],
    [
      [0, 0],
      [2, 0],
      [1, 0],
      [1, 2],
      [0, 2],
    ],
  ])('rejects nonzero-area self-crossings and adjacent edge backtracking', (...points) => {
    expect(matchDeliveryZones(delivery({ kind: 'POLYGON', points }), at(1, 1))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
  });
  it('matches a radius using its configured center and great-circle miles', () => {
    const zones = delivery({
      kind: 'RADIUS_MILES',
      miles: 1,
      center: { latitude: 0, longitude: 0 },
    });
    expect(matchDeliveryZones(zones, at(0, 0))).toEqual({ status: 'MATCH', zoneId: 'synthetic' });
    expect(matchDeliveryZones(zones, at(0.014, 0))).toEqual({
      status: 'MATCH',
      zoneId: 'synthetic',
    });
    expect(matchDeliveryZones(zones, at(0.015, 0))).toEqual({ status: 'OUTSIDE' });
  });
  it('does not invent an origin for legacy radius configuration', () => {
    expect(matchDeliveryZones(delivery({ kind: 'RADIUS_MILES', miles: 3 }), at(0, 0))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
  });
  it.each([
    [1, 1],
    [0, 1],
    [2, 2],
    [1, 0],
  ])('includes polygon interior/edge/vertex (%s,%s)', (lng, lat) => {
    expect(matchDeliveryZones(delivery(square), at(lng, lat))).toEqual({
      status: 'MATCH',
      zoneId: 'synthetic',
    });
  });
  it('handles concavity, winding and optional repeated closing point', () => {
    const points = [
      [0, 0],
      [2, 0],
      [2, 1],
      [1, 1],
      [1, 2],
      [0, 2],
    ];
    for (const ring of [points, [...points].reverse(), [...points, [0, 0]]]) {
      const zones = delivery({ kind: 'POLYGON', points: ring });
      expect(matchDeliveryZones(zones, at(0.5, 1.5)).status).toBe('MATCH');
      expect(matchDeliveryZones(zones, at(1.5, 1.5)).status).toBe('OUTSIDE');
    }
  });
  it.each([
    [
      [0, 0],
      [1, 1],
      [2, 2],
    ],
    [
      [0, 0],
      [2, 2],
      [0, 2],
      [2, 0],
    ],
    [
      [0, 0],
      [2, 0],
      [2, 0],
      [0, 2],
    ],
    [
      [179, 0],
      [-179, 0],
      [-179, 1],
      [179, 1],
    ],
  ])(
    'refuses degenerate, intersecting, duplicate or dateline-crossing polygon configuration',
    (...points) => {
      expect(matchDeliveryZones(delivery({ kind: 'POLYGON', points }), at(1, 1))).toEqual({
        status: 'UNRESOLVED',
        reason: 'CONFIGURATION',
      });
    },
  );
  it('matches only the configured country/postal code, with US ZIP+4 normalization', () => {
    const zones = delivery({ kind: 'ZIP_CODES', zips: ['95076'], country: 'US' });
    expect(matchDeliveryZones(zones, { postalCode: '95076-1234', country: 'US' })).toEqual({
      status: 'MATCH',
      zoneId: 'synthetic',
    });
    expect(matchDeliveryZones(zones, { postalCode: '95076', country: 'CA' })).toEqual({
      status: 'OUTSIDE',
    });
    expect(matchDeliveryZones(zones, { postalCode: '950761234', country: 'US' })).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
  });
  it('reports overlaps instead of choosing a fee by array order', () => {
    const zone = delivery(square).zones[0];
    if (!zone) throw new Error('Missing fixture');
    const zones = DeliverySchema.parse({
      zones: [
        { ...zone, id: 'z', feeCents: 500 },
        { ...zone, id: 'a' },
      ],
    });
    expect(matchDeliveryZones(zones, at(1, 1))).toEqual({
      status: 'AMBIGUOUS',
      zoneIds: ['a', 'z'],
    });
    zones.zones.reverse();
    expect(matchDeliveryZones(zones, at(1, 1))).toEqual({
      status: 'AMBIGUOUS',
      zoneIds: ['a', 'z'],
    });
  });
  it('does not mistake missing geometry/evidence for an outside address, or ignore an unknown overlapping zone', () => {
    expect(matchDeliveryZones(delivery(square), {})).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
    expect(
      matchDeliveryZones(
        delivery({ kind: 'DESCRIPTION', text: 'Owner must define area' }),
        at(1, 1),
      ),
    ).toEqual({ status: 'UNRESOLVED', reason: 'CONFIGURATION' });
    const zones = delivery(square);
    zones.zones.push({
      id: 'unknown',
      name: 'Unknown',
      feeCents: 600,
      minimumSubtotalCents: 0,
      active: true,
    });
    expect(matchDeliveryZones(zones, at(1, 1))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
  });
  it('ignores inactive zones and refuses invalid coordinates', () => {
    expect(matchDeliveryZones(delivery(square, { active: false }), at(1, 1))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
    expect(matchDeliveryZones(delivery(square), at(Number.NaN, 1))).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
    expect(matchDeliveryZones(delivery(square), at(1, 91))).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
  });
});
