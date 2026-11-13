import { CoordinatesSchema, DeliverySchema, type MenuDocument } from '@cassidys/contracts';

type Point = readonly [longitude: number, latitude: number];
export interface DeliveryAddressEvidence {
  coordinates?: { longitude: number; latitude: number };
  postalCode?: string;
  country?: string;
}
export type DeliveryZoneMatch =
  | { status: 'MATCH'; zoneId: string }
  | { status: 'AMBIGUOUS'; zoneIds: string[] }
  | { status: 'OUTSIDE' }
  | { status: 'UNRESOLVED'; reason: 'CONFIGURATION' | 'ADDRESS' };

// Geometry uses decimal degrees/distance, never currency. Local simple polygons
// use straight lon/lat edges, matching RFC7946; dateline-spanning rings are refused.
const EPSILON = 1e-12;
const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];
const cross = (a: Point, b: Point, p: Point) =>
  (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const onSegment = (a: Point, b: Point, p: Point) =>
  Math.abs(cross(a, b, p)) <= EPSILON &&
  p[0] >= Math.min(a[0], b[0]) - EPSILON &&
  p[0] <= Math.max(a[0], b[0]) + EPSILON &&
  p[1] >= Math.min(a[1], b[1]) - EPSILON &&
  p[1] <= Math.max(a[1], b[1]) + EPSILON;
function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  if (onSegment(a, b, c) || onSegment(a, b, d) || onSegment(c, d, a) || onSegment(c, d, b))
    return true;
  return cross(a, b, c) > 0 !== cross(a, b, d) > 0 && cross(c, d, a) > 0 !== cross(c, d, b) > 0;
}
function simpleRing(points: readonly Point[]): Point[] | undefined {
  const first = points[0],
    last = points.at(-1);
  if (!first || !last) return undefined;
  const ring = same(first, last) ? points.slice(0, -1) : [...points];
  if (ring.length < 3 || new Set(ring.map((p) => `${p[0]},${p[1]}`)).size !== ring.length)
    return undefined;
  if (Math.max(...ring.map((p) => p[0])) - Math.min(...ring.map((p) => p[0])) >= 180)
    return undefined;
  let area = 0;
  for (const [i, a] of ring.entries()) {
    const b = ring[(i + 1) % ring.length],
      c = ring[(i + 2) % ring.length];
    if (!b || !c) return undefined;
    area += cross(first, a, b);
    if (
      Math.abs(cross(a, b, c)) <= EPSILON &&
      (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0
    )
      return undefined;
    for (let j = i + 2; j < ring.length; j++) {
      if (i === 0 && j === ring.length - 1) continue;
      const start = ring[j],
        end = ring[(j + 1) % ring.length];
      if (!start || !end || intersects(a, b, start, end)) return undefined;
    }
  }
  return Math.abs(area) <= EPSILON ? undefined : ring;
}
/** The editor's check before a drawn shape is saved: 3 or more corners and no crossing lines. */
export function isSimplePolygon(points: readonly Point[]): boolean {
  return simpleRing(points) !== undefined;
}
function polygonContains(ring: readonly Point[], point: Point): boolean {
  let inside = false;
  for (const [i, a] of ring.entries()) {
    const b = ring[(i + 1) % ring.length];
    if (!b) return false;
    if (onSegment(a, b, point)) return true;
    if (
      a[1] > point[1] !== b[1] > point[1] &&
      point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}
function distanceMiles(a: Point, b: Point): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const h =
    Math.sin(rad(b[1] - a[1]) / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  // Mean Earth radius6371008.8m; statute mile1609.344m. Haversine great-circle distance.
  return 2 * (6371008.8 / 1609.344) * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h))));
}
function postal(value: string | undefined, country: string): string | undefined {
  const code = value?.trim().toUpperCase();
  if (!code) return undefined;
  if (country === 'US') return /^\d{5}(?:-\d{4})?$/.test(code) ? code.slice(0, 5) : undefined;
  return /^[A-Z0-9][A-Z0-9 -]{1,18}[A-Z0-9]$/.test(code) ? code.replaceAll(' ', '') : undefined;
}

/** Pure eligibility only. The hub resolves evidence; pricing still belongs to packages/pricing. */
export function matchDeliveryZones(
  delivery: MenuDocument['delivery'],
  address: DeliveryAddressEvidence,
): DeliveryZoneMatch {
  const parsed = DeliverySchema.safeParse(delivery);
  if (!parsed.success) return { status: 'UNRESOLVED', reason: 'CONFIGURATION' };
  const zones = parsed.data.zones.filter((zone) => zone.active);
  const cutOuts = (parsed.data.noDeliveryAreas ?? []).filter((area) => area.active);
  if (!zones.length) return { status: 'UNRESOLVED', reason: 'CONFIGURATION' };
  const coordinates = CoordinatesSchema.safeParse(address.coordinates);
  const point: Point | undefined = coordinates.success
    ? [coordinates.data.longitude, coordinates.data.latitude]
    : undefined;
  const country = address.country?.trim().toUpperCase();
  const matches: string[] = [];
  let missingAddress = false,
    missingConfiguration = false;
  for (const zone of zones) {
    const shape = zone.shape;
    if (!shape || shape.kind === 'DESCRIPTION') {
      missingConfiguration = true;
      continue;
    }
    if (shape.kind === 'ZIP_CODES') {
      const configured = shape.zips.map((code) => postal(code, shape.country));
      if (configured.some((code) => !code)) {
        missingConfiguration = true;
        continue;
      }
      const code = country ? postal(address.postalCode, country) : undefined;
      if (!code || !country) {
        missingAddress = true;
        continue;
      }
      if (country === shape.country && configured.includes(code)) matches.push(zone.id);
      continue;
    }
    if (shape.kind === 'RADIUS_MILES') {
      if (!shape.center) {
        missingConfiguration = true;
        continue;
      }
      if (!point) {
        missingAddress = true;
        continue;
      }
      if (
        distanceMiles([shape.center.longitude, shape.center.latitude], point) <=
        shape.miles + 1e-9
      )
        matches.push(zone.id);
      continue;
    }
    const ring = simpleRing(shape.points);
    if (!ring) {
      missingConfiguration = true;
      continue;
    }
    if (!point) {
      missingAddress = true;
      continue;
    }
    if (polygonContains(ring, point)) matches.push(zone.id);
  }
  // ADR-0017: a no-delivery shape is cut out of every zone; its edge counts as inside it.
  let cutOut = false;
  for (const area of cutOuts) {
    const ring = simpleRing(area.points);
    if (!ring) missingConfiguration = true;
    else if (!point) missingAddress = true;
    else if (polygonContains(ring, point)) cutOut = true;
  }
  // Unknown zones could overlap; never pick a cheaper/earlier configured fee by accident.
  if (missingConfiguration) return { status: 'UNRESOLVED', reason: 'CONFIGURATION' };
  if (missingAddress) return { status: 'UNRESOLVED', reason: 'ADDRESS' };
  if (cutOut) return { status: 'OUTSIDE' };
  // Only a menu that says so resolves an overlap, and only by its own listed order.
  if (matches.length > 1 && parsed.data.overlap !== 'FIRST_LISTED')
    return { status: 'AMBIGUOUS', zoneIds: matches.sort() };
  const zoneId = matches[0];
  return zoneId ? { status: 'MATCH', zoneId } : { status: 'OUTSIDE' };
}
