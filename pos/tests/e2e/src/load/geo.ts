/**
 * Made-up places for the rush: a shop, a 5-mile delivery circle around it, and synthetic
 * customer addresses that the fake address lookup (hub-process.ts) turns into coordinates.
 * The street name says where an address is, so the lookup needs no table: "Inside" streets
 * lie in one of eight directions within three miles; "Faraway Road" is about forty miles
 * north, outside the circle. No real address, person or phone number is used.
 */
export const SHOP = { latitude: 36.91, longitude: -121.76 };
export const ZONE_MILES = 5;
export const ZONE_ID = 'load_circle';

const DIRECTIONS = [
  'North',
  'Northeast',
  'East',
  'Southeast',
  'South',
  'Southwest',
  'West',
  'Northwest',
];
const MILE_LAT = 1 / 69;
const MILE_LNG = 1 / 55.8; // at about 36.9 degrees north

export interface SyntheticAddress {
  line1: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

/** Customer `i`'s address: inside the circle, or the one far away when `outside`. */
export function addressFor(i: number, outside = false): SyntheticAddress {
  const base = { city: 'Loadville', region: 'CA', postalCode: '95076', country: 'US' };
  if (outside) return { ...base, line1: `${String(100 + i)} Faraway Road` };
  const direction = DIRECTIONS[i % DIRECTIONS.length] ?? 'North';
  // Distance 0.5 to 3.0 miles in quarter-mile steps, by the number.
  const number = 10 + ((i * 7) % 11) * 10;
  return { ...base, line1: `${String(number)} ${direction} Inside Way` };
}

/** Where the fake lookup puts an address, or undefined for an address it does not know. */
export function coordinatesOf(line1: string): { latitude: number; longitude: number } | undefined {
  const far = /^(\d+) Faraway Road$/.exec(line1);
  if (far) return { latitude: SHOP.latitude + 0.58, longitude: SHOP.longitude };
  const inside = /^(\d+) (\w+) Inside Way$/.exec(line1);
  if (!inside) return undefined;
  const number = Number(inside[1]);
  const d = DIRECTIONS.indexOf(inside[2] ?? '');
  if (d < 0) return undefined;
  const miles = 0.5 + ((number - 10) / 10) * 0.25;
  const angle = (d * Math.PI) / 4;
  return {
    latitude: round6(SHOP.latitude + Math.cos(angle) * miles * MILE_LAT),
    longitude: round6(SHOP.longitude + Math.sin(angle) * miles * MILE_LNG),
  };
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** 555-01xx phone numbers (reserved for fiction), in E.164: customer `i` of at most 100. */
export function phoneFor(i: number): string {
  if (i < 0 || i > 99) throw new RangeError('Only 100 synthetic phone numbers exist');
  return `+1831555${String(100 + i).padStart(4, '0')}`;
}
