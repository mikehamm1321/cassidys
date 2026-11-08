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
/** Conservative identity: punctuation and apartment/unit remain significant. Store only its hash. */
export function addressCacheKey(address: GeocodingAddress): string {
  const input = GeocodingAddressSchema.parse(address);
  return JSON.stringify(
    [input.line1, input.line2, input.city, input.region, input.postalCode, input.country].map(
      (part) => part.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase(),
    ),
  );
}
