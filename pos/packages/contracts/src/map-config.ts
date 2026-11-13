import { z } from 'zod';
import { CoordinatesSchema } from './geocoding';

/**
 * ADR-0016: what a terminal needs to draw the delivery map. GET /v1/map-config (a signed-in
 * staff session on a paired terminal).
 *
 * The only map token a terminal may ever hold is a Mapbox PUBLIC token (it starts with `pk.`).
 * A secret token (`sk.`) fails this schema, so neither the hub can send one nor a terminal
 * accept one. `map: null` means no public token is set on the hub: the screens show their
 * lists instead of a map and stay fully usable.
 */
export const MAPBOX_PUBLIC_TOKEN_PATTERN = /^pk\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}$/;

export const MapConfigResponseSchema = z
  .object({
    map: z
      .object({
        provider: z.literal('mapbox'),
        publicToken: z.string().max(500).regex(MAPBOX_PUBLIC_TOKEN_PATTERN),
      })
      .strict()
      .nullable(),
    /** The shop's own position (route setting, else the delivery radius centre), if known. */
    shop: CoordinatesSchema.nullable(),
  })
  .strict();
export type MapConfigResponse = z.infer<typeof MapConfigResponseSchema>;
