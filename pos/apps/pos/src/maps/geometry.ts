import type { Coordinates, DeliveryZone, LngLat, ZoneShape } from './types';

/** Mean Earth radius in miles. */
const EARTH_MILES = 3958.8;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const toDegrees = (radians: number) => (radians * 180) / Math.PI;

export const lngLat = (point: Coordinates): LngLat => [point.longitude, point.latitude];

/**
 * A radius zone drawn as a polygon (so it scales with zoom like the streets do): `steps`
 * points at the given distance from the centre on a sphere, closed with the first point.
 * This only draws the area; whether an address is inside is the hub's answer.
 */
export function circleRing(center: Coordinates, miles: number, steps = 64): LngLat[] {
  const lat1 = toRadians(center.latitude);
  const lon1 = toRadians(center.longitude);
  const d = miles / EARTH_MILES;
  const ring: LngLat[] = [];
  for (let i = 0; i < steps; i++) {
    const bearing = (2 * Math.PI * i) / steps;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearing),
    );
    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(bearing) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
      );
    ring.push([toDegrees(lon2), toDegrees(lat2)]);
  }
  const first = ring[0];
  if (first) ring.push([first[0], first[1]]);
  return ring;
}

/** The active zones that have geometry: radius zones with a centre, and polygons. */
export function zoneShapes(zones: readonly DeliveryZone[]): ZoneShape[] {
  const shapes: ZoneShape[] = [];
  for (const zone of zones) {
    if (!zone.active) continue;
    const shape = zone.shape;
    if (shape?.kind === 'RADIUS_MILES' && shape.center) {
      shapes.push({ id: zone.id, name: zone.name, ring: circleRing(shape.center, shape.miles) });
    } else if (shape?.kind === 'POLYGON') {
      const ring: LngLat[] = shape.points.map(([lon, lat]) => [lon, lat]);
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first && last && (first[0] !== last[0] || first[1] !== last[1]))
        ring.push([first[0], first[1]]);
      shapes.push({ id: zone.id, name: zone.name, ring });
    }
  }
  return shapes;
}
