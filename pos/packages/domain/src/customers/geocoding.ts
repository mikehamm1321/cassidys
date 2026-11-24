import {
  GeocodingAddressSchema,
  type CustomerInput,
  type GeocodingAddress,
  type CachedGeocode,
  type GeocoderResult,
} from '@cassidys/contracts';

/** T03a supports only explicitly licensed permanent storage. Temporary providers need a separate retention implementation. */
export interface Geocoder {
  name: string;
  storage: 'PERMANENT_ALLOWED' | 'TEMPORARY';
  freshForSeconds: number;
  locate: (address: GeocodingAddress, signal: AbortSignal) => Promise<GeocoderResult>;
}
export interface GeocodeCache {
  get: (key: string) => Promise<CachedGeocode | undefined>;
  /** Persist only if newer than the existing observation; read afterward to obtain the winner. */
  put: (key: string, record: CachedGeocode) => Promise<void>;
}
export function geocodingAddress(address: CustomerInput['addresses'][number]): GeocodingAddress {
  const { line1, line2, city, region, postalCode, country } = address;
  return GeocodingAddressSchema.parse({ line1, line2, city, region, postalCode, country });
}
const keyPart = (part: string) => part.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
function keyOf(input: GeocodingAddress, unit: string): string {
  return JSON.stringify(
    [input.line1, unit, input.city, input.region, input.postalCode, input.country].map(keyPart),
  );
}

/**
 * Conservative identity of a street address: punctuation remains significant. Store only its
 * hash. N-9 (review B2): the apartment/unit (line 2) is left out, because it is never sent to
 * the provider: every unit of one building is one lookup. Its place in the key stays (empty),
 * so an address without a unit has the same key it had before; a row an older hub stored
 * under a key with the unit is no longer read (looked up once more, then swept as an orphan).
 */
export function addressCacheKey(address: GeocodingAddress): string {
  return keyOf(GeocodingAddressSchema.parse(address), '');
}

/**
 * Every key a stored answer for this address may be under: the street key, and the key with
 * the unit that hubs before N-9 wrote. Erasing a customer removes both.
 */
export function addressCacheKeysForErasure(address: GeocodingAddress): string[] {
  const input = GeocodingAddressSchema.parse(address);
  return [...new Set([keyOf(input, ''), keyOf(input, input.line2)])];
}

/**
 * N-9 (review B1): a "no match" or "ambiguous" answer is asked again after a day (a street
 * the provider learns next week must not stay refused for a year); a located address keeps
 * the provider's own lifetime. The one place the lifetime of a stored answer is decided.
 */
export const UNRESOLVED_GEOCODE_FRESH_SECONDS = 86_400;
export function geocodeFreshForSeconds(result: GeocoderResult, providerSeconds: number): number {
  return result.kind === 'MATCH'
    ? providerSeconds
    : Math.min(providerSeconds, UNRESOLVED_GEOCODE_FRESH_SECONDS);
}
