import type { MenuDocument } from '@cassidys/contracts';
import { circlePolygon, isSimplePolygon } from '@cassidys/domain';
import { slugId } from './document';

/**
 * The drawn delivery area (ADR-0017, Q-69) as the back office edits it: delivery shapes are
 * POLYGON zones, "we do not deliver here" shapes are `delivery.noDeliveryAreas`. Everything
 * here is a pure change to the menu draft; the hub decides who is inside.
 */
export type Delivery = MenuDocument['delivery'];
type Zone = Delivery['zones'][number];
/** Longitude first, as the menu stores a polygon. */
export type Corner = [number, number];

export interface AreaShape {
  /** Unique in the editor: `zone:<id>` or `cut:<id>`. */
  key: string;
  id: string;
  name: string;
  kind: 'DELIVERY' | 'NO_DELIVERY';
  points: Corner[];
  feeCents: number;
  minimumSubtotalCents: number;
  active: boolean;
}

export const MAX_CORNERS = 128;
export const MAX_NO_DELIVERY_SHAPES = 50;
/** Corners a circle becomes: enough to look round, few enough to move by hand. */
export const CIRCLE_CORNERS = 32;

const corners = (points: readonly (readonly [number, number])[]): Corner[] =>
  points.map(([lon, lat]) => [lon, lat]);

/** Delivery shapes in their listed order (the order that decides an overlap), then cut-outs. */
export function drawnShapes(delivery: Delivery): AreaShape[] {
  const shapes: AreaShape[] = [];
  for (const zone of delivery.zones)
    if (zone.shape?.kind === 'POLYGON')
      shapes.push({
        key: `zone:${zone.id}`,
        id: zone.id,
        name: zone.name,
        kind: 'DELIVERY',
        points: corners(zone.shape.points),
        feeCents: zone.feeCents,
        minimumSubtotalCents: zone.minimumSubtotalCents,
        active: zone.active,
      });
  for (const area of delivery.noDeliveryAreas ?? [])
    shapes.push({
      key: `cut:${area.id}`,
      id: area.id,
      name: area.name,
      kind: 'NO_DELIVERY',
      points: corners(area.points),
      feeCents: 0,
      minimumSubtotalCents: 0,
      active: area.active,
    });
  return shapes;
}

/** The circle in use, if any: the starting outline. */
export function activeCircle(
  delivery: Delivery,
): { zone: Zone; center: { latitude: number; longitude: number }; miles: number } | undefined {
  for (const zone of delivery.zones)
    if (zone.active && zone.shape?.kind === 'RADIUS_MILES' && zone.shape.center)
      return { zone, center: zone.shape.center, miles: zone.shape.miles };
  return undefined;
}

/** Why these corners cannot be saved as a shape, in the owner's words; undefined when fine. */
export function cornersProblem(points: readonly Corner[]): string | undefined {
  if (points.length > MAX_CORNERS)
    return `A shape can have at most ${String(MAX_CORNERS)} corners.`;
  for (const [lon, lat] of points)
    if (!(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90))
      return 'A corner needs a latitude between -90 and 90 and a longitude between -180 and 180.';
  if (points.length < 3) return 'A shape needs at least 3 corners.';
  if (!isSimplePolygon(points))
    return 'The lines of the shape would cross or fold back. Place the corners in order around the area.';
  return undefined;
}

const takenIds = (delivery: Delivery) => [
  ...delivery.zones.map((zone) => zone.id),
  ...(delivery.noDeliveryAreas ?? []).map((area) => area.id),
];

/** Owner, 2026-11-14: "only for delivery $7 fee". What a new delivery shape charges. */
export const DEFAULT_DELIVERY_FEE_CENTS = 700;
/** Owner, 2026-11-23 (Q-06): "Minimum delivery is $25." What a new delivery shape asks for. */
export const DEFAULT_DELIVERY_MINIMUM_CENTS = 2500;

/**
 * Fee and minimum a new delivery shape starts with: the first zone's (what the shop charges
 * today); with no zone yet, the owner's $7.00 fee and $25.00 minimum.
 */
function startingMoney(delivery: Delivery): { feeCents: number; minimumSubtotalCents: number } {
  const from = delivery.zones.find((zone) => zone.active) ?? delivery.zones[0];
  return {
    feeCents: from?.feeCents ?? DEFAULT_DELIVERY_FEE_CENTS,
    minimumSubtotalCents: from?.minimumSubtotalCents ?? DEFAULT_DELIVERY_MINIMUM_CENTS,
  };
}

/** A new, not yet saved shape. It enters the draft with its third corner. */
export function newShape(
  delivery: Delivery,
  kind: AreaShape['kind'],
  pending: readonly AreaShape[],
): AreaShape {
  const taken = [...takenIds(delivery), ...pending.map((shape) => shape.id)];
  const id = slugId(kind === 'DELIVERY' ? 'delivery area' : 'no delivery', taken);
  const count =
    [...drawnShapes(delivery), ...pending].filter((shape) => shape.kind === kind).length + 1;
  const base = kind === 'DELIVERY' ? 'Delivery area' : 'No delivery';
  return {
    key: `${kind === 'DELIVERY' ? 'zone' : 'cut'}:${id}`,
    id,
    name: count === 1 ? base : `${base} ${String(count)}`,
    kind,
    points: [],
    ...(kind === 'DELIVERY' ? startingMoney(delivery) : { feeCents: 0, minimumSubtotalCents: 0 }),
    active: true,
  };
}

/**
 * ADR-0017: the overlap rule belongs to the drawn shapes alone. It is set while every zone
 * in use is a drawn shape (their order on the screen is then the whole order), and taken
 * off as soon as a circle or another stored zone is in use beside them or no shape is: the
 * owner cannot order those on the screen, so the hub must not pick a fee between them.
 */
export function withOverlapRule(delivery: Delivery): Delivery {
  const active = delivery.zones.filter((zone) => zone.active);
  const drawnOnly = active.length > 0 && active.every((zone) => zone.shape?.kind === 'POLYGON');
  const { overlap: _dropped, ...rest } = delivery;
  return drawnOnly ? { ...rest, overlap: 'FIRST_LISTED' } : rest;
}

/** A zone in use that is not a drawn shape (the circle, a ZIP list), beside drawn ones. */
export function mixedWith(delivery: Delivery): Zone | undefined {
  const active = delivery.zones.filter((zone) => zone.active);
  if (!active.some((zone) => zone.shape?.kind === 'POLYGON')) return undefined;
  return active.find((zone) => zone.shape?.kind !== 'POLYGON');
}

const withoutShape = (delivery: Delivery, key: string): Delivery => {
  const zones = delivery.zones.filter((zone) => `zone:${zone.id}` !== key);
  const areas = (delivery.noDeliveryAreas ?? []).filter((area) => `cut:${area.id}` !== key);
  const { noDeliveryAreas: _dropped, ...rest } = delivery;
  return { ...rest, zones, ...(areas.length > 0 ? { noDeliveryAreas: areas } : {}) };
};

/**
 * Write one shape into the draft, in place when it is already there (a delivery shape keeps
 * its place in the list), at the end when new or when its kind changed. A draft whose
 * zones in use are all drawn shapes says how overlaps are settled: the shape listed first.
 */
export function putShape(delivery: Delivery, shape: AreaShape): Delivery {
  const zone: Zone = {
    id: shape.id,
    name: shape.name,
    feeCents: shape.feeCents,
    minimumSubtotalCents: shape.minimumSubtotalCents,
    shape: { kind: 'POLYGON', points: shape.points },
    active: shape.active,
  };
  const area = { id: shape.id, name: shape.name, points: shape.points, active: shape.active };
  const zoneAt = delivery.zones.findIndex((z) => `zone:${z.id}` === shape.key);
  const areas = delivery.noDeliveryAreas ?? [];
  const areaAt = areas.findIndex((a) => `cut:${a.id}` === shape.key);
  let next: Delivery;
  if (shape.kind === 'DELIVERY' && zoneAt >= 0)
    next = { ...delivery, zones: delivery.zones.map((z, i) => (i === zoneAt ? zone : z)) };
  else if (shape.kind === 'NO_DELIVERY' && areaAt >= 0)
    next = { ...delivery, noDeliveryAreas: areas.map((a, i) => (i === areaAt ? area : a)) };
  else {
    const cleared = withoutShape(delivery, shape.key);
    next =
      shape.kind === 'DELIVERY'
        ? { ...cleared, zones: [...cleared.zones, zone] }
        : { ...cleared, noDeliveryAreas: [...(cleared.noDeliveryAreas ?? []), area] };
  }
  return withOverlapRule(next);
}

export function removeShape(delivery: Delivery, key: string): Delivery {
  return withOverlapRule(withoutShape(delivery, key));
}

/** Delivery shape ↔ no-delivery shape. The key changes with the kind. */
export function withKind(shape: AreaShape, kind: AreaShape['kind'], delivery: Delivery): AreaShape {
  if (shape.kind === kind) return shape;
  return {
    ...shape,
    kind,
    key: `${kind === 'DELIVERY' ? 'zone' : 'cut'}:${shape.id}`,
    ...(kind === 'DELIVERY' ? startingMoney(delivery) : { feeCents: 0, minimumSubtotalCents: 0 }),
  };
}

/** Move a delivery shape one place earlier (-1) or later (+1) among the delivery shapes. */
export function moveShape(delivery: Delivery, key: string, by: -1 | 1): Delivery {
  const drawn = delivery.zones
    .map((zone, index) => ({ zone, index }))
    .filter(({ zone }) => zone.shape?.kind === 'POLYGON');
  const at = drawn.findIndex(({ zone }) => `zone:${zone.id}` === key);
  const from = drawn[at];
  const to = drawn[at + by];
  if (!from || !to) return delivery;
  const zones = [...delivery.zones];
  zones[from.index] = to.zone;
  zones[to.index] = from.zone;
  return withOverlapRule({ ...delivery, zones });
}

/**
 * The circle becomes a shape with the same fee and minimum, and the circle is switched off
 * (kept, so it can be switched back on and the shop's position is not lost).
 */
export function convertCircle(delivery: Delivery): { delivery: Delivery; key: string } | undefined {
  const circle = activeCircle(delivery);
  if (!circle) return undefined;
  const id = slugId('delivery area', takenIds(delivery));
  const shape: AreaShape = {
    key: `zone:${id}`,
    id,
    name: 'Delivery area',
    kind: 'DELIVERY',
    points: circlePolygon(circle.center, circle.miles, CIRCLE_CORNERS),
    feeCents: circle.zone.feeCents,
    minimumSubtotalCents: circle.zone.minimumSubtotalCents,
    active: true,
  };
  const off: Delivery = {
    ...delivery,
    zones: delivery.zones.map((zone) =>
      zone.id === circle.zone.id ? { ...zone, active: false } : zone,
    ),
  };
  return { delivery: putShape(off, shape), key: shape.key };
}

/** Six decimals (about 4 inches): what a tap or a drag is worth, and short enough to read. */
export const roundCorner = ([lon, lat]: Corner): Corner => [
  Number(lon.toFixed(6)),
  Number(lat.toFixed(6)),
];

/** "36.925226" → the number, or undefined for anything that is not a plain decimal. */
export function parseDegrees(text: string): number | undefined {
  const t = text.trim();
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
}
