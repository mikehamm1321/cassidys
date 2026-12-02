import { describe, expect, it } from 'vitest';
import { DeliverySchema, MenuDocumentSchema } from '@cassidys/contracts';
import { circlePolygon } from '../src/delivery/shapes';
import { isSimplePolygon, matchDeliveryZones } from '../src/delivery/zones';

// ADR-0017: no-delivery shapes cut out of the area, and "first listed wins" for overlaps.
// Synthetic geometry only; no real boundary.
const at = (longitude: number, latitude: number) => ({ coordinates: { longitude, latitude } });
const box = (west: number, south: number, east: number, north: number) => [
  [west, south],
  [east, south],
  [east, north],
  [west, north],
];
const zone = (id: string, points: number[][], extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  feeCents: 300,
  minimumSubtotalCents: 1500,
  shape: { kind: 'POLYGON', points },
  ...extra,
});
const pocket = (points: number[][], extra: Record<string, unknown> = {}) => ({
  id: 'pocket',
  name: 'Pocket',
  points,
  ...extra,
});
const cut = (extra: Record<string, unknown> = {}) =>
  DeliverySchema.parse({
    zones: [zone('area', box(0, 0, 2, 2))],
    noDeliveryAreas: [pocket(box(0.5, 0.5, 1, 1), extra)],
  });

describe('no-delivery shapes cut out of the delivery area (ADR-0017)', () => {
  it('accepts inside the area, on its edge, and beside the cut-out', () => {
    expect(matchDeliveryZones(cut(), at(1.5, 1.5))).toEqual({ status: 'MATCH', zoneId: 'area' });
    expect(matchDeliveryZones(cut(), at(2, 1))).toEqual({ status: 'MATCH', zoneId: 'area' });
    expect(matchDeliveryZones(cut(), at(1.000001, 0.75))).toEqual({
      status: 'MATCH',
      zoneId: 'area',
    });
  });
  it('refuses outside the area', () => {
    expect(matchDeliveryZones(cut(), at(2.000001, 1))).toEqual({ status: 'OUTSIDE' });
  });
  it('refuses inside a cut-out and on its edge and corner', () => {
    expect(matchDeliveryZones(cut(), at(0.75, 0.75))).toEqual({ status: 'OUTSIDE' });
    expect(matchDeliveryZones(cut(), at(1, 0.75))).toEqual({ status: 'OUTSIDE' });
    expect(matchDeliveryZones(cut(), at(0.5, 0.5))).toEqual({ status: 'OUTSIDE' });
  });
  it('ignores a cut-out that is switched off', () => {
    expect(matchDeliveryZones(cut({ active: false }), at(0.75, 0.75))).toEqual({
      status: 'MATCH',
      zoneId: 'area',
    });
  });
  it('cuts out of every kind of zone, a circle included', () => {
    const delivery = DeliverySchema.parse({
      zones: [
        {
          ...zone('circle', []),
          shape: { kind: 'RADIUS_MILES', miles: 100, center: { latitude: 0, longitude: 0 } },
        },
      ],
      noDeliveryAreas: [pocket(box(0.5, 0.5, 1, 1))],
    });
    expect(matchDeliveryZones(delivery, at(0.75, 0.75))).toEqual({ status: 'OUTSIDE' });
    expect(matchDeliveryZones(delivery, at(0.2, 0.2))).toEqual({
      status: 'MATCH',
      zoneId: 'circle',
    });
  });
  it('does not guess when a cut-out cannot be read or the address has no position', () => {
    const bowTie = [
      [0.5, 0.5],
      [1, 1],
      [1, 0.5],
      [0.5, 1],
    ];
    const broken = DeliverySchema.parse({
      zones: [zone('area', box(0, 0, 2, 2))],
      noDeliveryAreas: [pocket(bowTie)],
    });
    expect(matchDeliveryZones(broken, at(1.5, 1.5))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
    // A ZIP zone alone needs no position; with a cut-out the address might be inside it.
    const zip = DeliverySchema.parse({
      zones: [{ ...zone('town', []), shape: { kind: 'ZIP_CODES', zips: ['95000'] } }],
      noDeliveryAreas: [pocket(box(0.5, 0.5, 1, 1))],
    });
    expect(matchDeliveryZones(zip, { postalCode: '95000', country: 'US' })).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
    expect(
      matchDeliveryZones(zip, { ...at(0.75, 0.75), postalCode: '95000', country: 'US' }),
    ).toEqual({ status: 'OUTSIDE' });
    expect(matchDeliveryZones(zip, { ...at(3, 3), postalCode: '95000', country: 'US' })).toEqual({
      status: 'MATCH',
      zoneId: 'town',
    });
  });
  it('is not a delivery area by itself', () => {
    const only = DeliverySchema.parse({ zones: [], noDeliveryAreas: [pocket(box(0, 0, 1, 1))] });
    expect(matchDeliveryZones(only, at(3, 3))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
  });
});

describe('overlapping shapes with their own fees (ADR-0017)', () => {
  const inner = zone('inner', box(0, 0, 1, 1));
  const outer = zone('outer', box(0, 0, 3, 3), { feeCents: 500 });
  it('stays AMBIGUOUS for a menu that never chose a rule', () => {
    expect(
      matchDeliveryZones(DeliverySchema.parse({ zones: [inner, outer] }), at(0.5, 0.5)),
    ).toEqual({ status: 'AMBIGUOUS', zoneIds: ['inner', 'outer'] });
  });
  it('uses the shape listed first when the menu says so', () => {
    const listed = DeliverySchema.parse({ zones: [inner, outer], overlap: 'FIRST_LISTED' });
    expect(matchDeliveryZones(listed, at(0.5, 0.5))).toEqual({ status: 'MATCH', zoneId: 'inner' });
    expect(matchDeliveryZones(listed, at(2, 2))).toEqual({ status: 'MATCH', zoneId: 'outer' });
    expect(matchDeliveryZones(listed, at(4, 4))).toEqual({ status: 'OUTSIDE' });
    const reversed = DeliverySchema.parse({ zones: [outer, inner], overlap: 'FIRST_LISTED' });
    expect(matchDeliveryZones(reversed, at(0.5, 0.5))).toEqual({
      status: 'MATCH',
      zoneId: 'outer',
    });
  });
  it('does not pick the first listed zone while the address has no position', () => {
    const listed = DeliverySchema.parse({
      zones: [{ ...inner, shape: { kind: 'ZIP_CODES', zips: ['95000'] } }, outer],
      overlap: 'FIRST_LISTED',
    });
    expect(matchDeliveryZones(listed, { postalCode: '95000', country: 'US' })).toEqual({
      status: 'UNRESOLVED',
      reason: 'ADDRESS',
    });
  });
  it('skips a first shape that is switched off', () => {
    const listed = DeliverySchema.parse({
      zones: [{ ...inner, active: false }, outer],
      overlap: 'FIRST_LISTED',
    });
    expect(matchDeliveryZones(listed, at(0.5, 0.5))).toEqual({ status: 'MATCH', zoneId: 'outer' });
  });
  it('still refuses a cut-out, and still does not guess past an unreadable zone', () => {
    const listed = DeliverySchema.parse({
      zones: [inner, outer],
      overlap: 'FIRST_LISTED',
      noDeliveryAreas: [pocket(box(0.4, 0.4, 0.6, 0.6))],
    });
    expect(matchDeliveryZones(listed, at(0.5, 0.5))).toEqual({ status: 'OUTSIDE' });
    const unknown = DeliverySchema.parse({
      zones: [inner, { ...outer, shape: { kind: 'DESCRIPTION', text: 'North side' } }],
      overlap: 'FIRST_LISTED',
    });
    expect(matchDeliveryZones(unknown, at(0.5, 0.5))).toEqual({
      status: 'UNRESOLVED',
      reason: 'CONFIGURATION',
    });
  });
});

describe('existing menus stay valid (ADR-0017)', () => {
  it('adds nothing to a menu that has neither field', () => {
    const parsed = DeliverySchema.parse({ zones: [zone('area', box(0, 0, 2, 2))] });
    expect(Object.keys(parsed).sort()).toEqual(['feeTaxable', 'zones']);
  });
  it('refuses an unknown overlap rule and a cut-out with two corners', () => {
    expect(DeliverySchema.safeParse({ zones: [], overlap: 'CHEAPEST' }).success).toBe(false);
    expect(
      DeliverySchema.safeParse({
        zones: [],
        noDeliveryAreas: [
          pocket([
            [0, 0],
            [1, 1],
          ]),
        ],
      }).success,
    ).toBe(false);
    expect(MenuDocumentSchema.shape.delivery).toBeDefined();
  });
});

describe('shape helpers for the editor', () => {
  it('tells a simple shape from one whose lines cross', () => {
    expect(isSimplePolygon(box(0, 0, 1, 1) as [number, number][])).toBe(true);
    expect(
      isSimplePolygon([
        [0, 0],
        [1, 1],
        [1, 0],
        [0, 1],
      ]),
    ).toBe(false);
    expect(
      isSimplePolygon([
        [0, 0],
        [1, 1],
      ]),
    ).toBe(false);
  });
  it('turns a circle into corners that sit on the circle', () => {
    const center = { latitude: 36.925226, longitude: -121.763197 };
    const points = circlePolygon(center, 2, 32);
    expect(points).toHaveLength(32);
    expect(isSimplePolygon(points)).toBe(true);
    for (const [lon, lat] of points) {
      expect(Number(lon.toFixed(6))).toBe(lon);
      expect(Number(lat.toFixed(6))).toBe(lat);
    }
    const radius = (miles: number) =>
      DeliverySchema.parse({
        zones: [{ ...zone('r', []), shape: { kind: 'RADIUS_MILES', miles, center } }],
      });
    for (const [longitude, latitude] of points) {
      const corner = { coordinates: { longitude, latitude } };
      expect(matchDeliveryZones(radius(2.001), corner).status).toBe('MATCH');
      expect(matchDeliveryZones(radius(1.999), corner).status).toBe('OUTSIDE');
    }
    // The shop is inside its own shape.
    const drawn = DeliverySchema.parse({ zones: [zone('drawn', points)] });
    expect(matchDeliveryZones(drawn, { coordinates: center })).toEqual({
      status: 'MATCH',
      zoneId: 'drawn',
    });
  });
});
