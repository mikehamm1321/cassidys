/** Mean Earth radius 6371008.8 m in statute miles (1609.344 m), as the zone matcher uses. */
const EARTH_MILES = 6371008.8 / 1609.344;
const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const toDegrees = (radians: number) => (radians * 180) / Math.PI;
const round6 = (value: number) => Number(value.toFixed(6));

/**
 * ADR-0017: a circle as `corners` polygon points `[longitude, latitude]` on the circle, in
 * the order a polygon zone stores them, rounded to six decimals (about 4 inches). The back
 * office uses it to turn the delivery radius into a shape the owner can then move corner by
 * corner. The straight sides run just inside the circle (about 50 feet at most for 2 miles
 * and 32 corners); nothing else here decides whether an address is inside.
 */
export function circlePolygon(
  center: { latitude: number; longitude: number },
  miles: number,
  corners = 32,
): [number, number][] {
  const lat1 = toRadians(center.latitude);
  const lon1 = toRadians(center.longitude);
  const d = miles / EARTH_MILES;
  const points: [number, number][] = [];
  for (let i = 0; i < corners; i++) {
    const bearing = (2 * Math.PI * i) / corners;
    const lat2 = Math.asin(
      Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearing),
    );
    const lon2 =
      lon1 +
      Math.atan2(
        Math.sin(bearing) * Math.sin(d) * Math.cos(lat1),
        Math.cos(d) - Math.sin(lat1) * Math.sin(lat2),
      );
    points.push([round6(toDegrees(lon2)), round6(toDegrees(lat2))]);
  }
  return points;
}
