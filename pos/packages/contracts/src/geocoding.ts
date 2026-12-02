import { z } from 'zod';
import { CustomerAddressSchema } from './customer';

/** Only address components cross a future provider boundary; no person/contact/instructions. */
export const GeocodingAddressSchema = CustomerAddressSchema.pick({
  line1: true,
  line2: true,
  city: true,
  region: true,
  postalCode: true,
  country: true,
});
export type GeocodingAddress = z.infer<typeof GeocodingAddressSchema>;
export const CoordinatesSchema = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  })
  .strict();
export const GeocodePrecisionSchema = z.enum(['ROOFTOP', 'STREET', 'POSTAL', 'LOCALITY']);
export const GeocoderResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('MATCH'),
      coordinates: CoordinatesSchema,
      precision: GeocodePrecisionSchema,
    })
    .strict(),
  z.object({ kind: z.literal('NO_MATCH') }).strict(),
  z.object({ kind: z.literal('AMBIGUOUS') }).strict(),
]);
export type GeocoderResult = z.infer<typeof GeocoderResultSchema>;
export const CachedGeocodeSchema = z
  .object({
    provider: z.string().min(1).max(100),
    storage: z.literal('PERMANENT_ALLOWED'),
    lookedUpAt: z.iso.datetime(),
    freshUntil: z.iso.datetime(),
    result: GeocoderResultSchema,
  })
  .strict()
  .refine(
    (value) => Date.parse(value.freshUntil) > Date.parse(value.lookedUpAt),
    'Cache freshness must end after lookup',
  );
export type CachedGeocode = z.infer<typeof CachedGeocodeSchema>;
export const AddressLocationSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('MATCH'),
      coordinates: CoordinatesSchema,
      precision: GeocodePrecisionSchema,
      provider: z.string(),
      lookedUpAt: z.iso.datetime(),
      freshUntil: z.iso.datetime(),
      source: z.enum(['CACHE', 'PROVIDER']),
      stale: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal('UNRESOLVED'),
      reason: z.enum(['NO_MATCH', 'AMBIGUOUS', 'NOT_CONFIGURED', 'UNAVAILABLE']),
    })
    .strict(),
]);
export type AddressLocation = z.infer<typeof AddressLocationSchema>;
