import type { FastifyInstance } from 'fastify';
import { MAPBOX_PUBLIC_TOKEN_PATTERN, RouteSuggestionSettingsSchema } from '@cassidys/contracts';
import type { AddressSuggester, Geocoder } from '@cassidys/domain';
import type { AppConfig } from '../config';
import { shopFromZones } from '../routes/route-suggestions';
import { mapboxGeocoder, mapboxSuggester } from './mapbox';

export type AddressLookupConfig = Pick<
  AppConfig,
  'NODE_ENV' | 'MAPBOX_TOKEN' | 'MAPBOX_PUBLIC_TOKEN' | 'MAPBOX_STORED_LOOKUPS' | 'MAPBOX_API_URL'
>;

export interface AddressLookup {
  /** Suggestions while typing (temporary mode, never stored). */
  suggester: AddressSuggester | undefined;
  /** The stored lookup (permanent mode, billed): only when the owner turned it on. */
  geocoder: Geocoder | undefined;
  /** The token a terminal may draw the map with: always a public `pk.` one, or none. */
  mapToken: string | undefined;
}

/**
 * Wave 12 (w49, ADR-0016): which Mapbox lookups this hub has, from its settings.
 *
 * - Suggestions whenever `MAPBOX_TOKEN` is set.
 * - The stored lookup only with `MAPBOX_STORED_LOOKUPS=on` (Mapbox bills it; H-SPEND).
 * - In tests, a token without `MAPBOX_API_URL` builds no provider at all, so no test run can
 *   ever reach Mapbox; the map token is still reported (it causes no call from the hub).
 * - The map token is `MAPBOX_PUBLIC_TOKEN`, else `MAPBOX_TOKEN` only if it is public. A secret
 *   token is never handed out, checked again here even though the settings check refuses it.
 */
export function addressLookupFor(config: AddressLookupConfig): AddressLookup {
  const token = config.MAPBOX_TOKEN;
  const blockedInTests = config.NODE_ENV === 'test' && config.MAPBOX_API_URL === undefined;
  const build = token !== undefined && !blockedInTests;
  const provider = { token: token ?? '', baseUrl: config.MAPBOX_API_URL };
  return {
    suggester: build ? mapboxSuggester(provider) : undefined,
    geocoder: build && config.MAPBOX_STORED_LOOKUPS === 'on' ? mapboxGeocoder(provider) : undefined,
    mapToken: [config.MAPBOX_PUBLIC_TOKEN, token].find(
      (candidate): candidate is string =>
        candidate !== undefined &&
        candidate.length <= 500 &&
        MAPBOX_PUBLIC_TOKEN_PATTERN.test(candidate),
    ),
  };
}

/**
 * The shop's own position, if the hub knows it: the route-suggestion setting, else the
 * centre of the first circular delivery zone. The suggestion bias and the map share it.
 */
export async function shopPosition(
  app: FastifyInstance,
): Promise<{ latitude: number; longitude: number } | undefined> {
  const db = app.db;
  if (!db) return undefined;
  try {
    const location = await db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', app.locationId)
      .executeTakeFirst();
    const route = RouteSuggestionSettingsSchema.safeParse(
      location?.settings['routeSuggestions'] ?? {},
    );
    return (
      (route.success ? route.data.shop : undefined) ??
      shopFromZones((await app.menuSource.latest(app.locationId))?.document.delivery.zones)
    );
  } catch {
    // A position is a nicety: without it suggestions are less local and the map less centred.
    return undefined;
  }
}
