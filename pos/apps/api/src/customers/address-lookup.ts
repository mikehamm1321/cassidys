import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import {
  MAPBOX_PUBLIC_TOKEN_PATTERN,
  RouteSuggestionSettingsSchema,
  type PublishedMenu,
} from '@cassidys/contracts';
import type { SupportIncidentStore } from '@cassidys/database';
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

/** N-9: the Support incident the hub opens itself when delivery cannot be priced. */
export const DELIVERY_LOOKUP_CHECK_ID = 'delivery-lookups';

/**
 * The published delivery area can only be checked with a stored position: an active circle or
 * drawn shape, or an active no-delivery cut-out (the same rule as orders/delivery.ts uses
 * before it asks for a lookup). A ZIP-only area needs none.
 */
export function deliveryAreaNeedsPositions(
  delivery: Pick<PublishedMenu['document']['delivery'], 'zones' | 'noDeliveryAreas'>,
): boolean {
  return (
    delivery.zones.some(
      (zone) =>
        zone.active && (zone.shape?.kind === 'RADIUS_MILES' || zone.shape?.kind === 'POLYGON'),
    ) || (delivery.noDeliveryAreas ?? []).some((area) => area.active)
  );
}

/**
 * N-9 (review A2): why every delivery would be refused, or undefined when nothing is wrong.
 * `geocoder` is the stored lookup the hub actually built. Names settings only: never a token,
 * an address or a URL.
 */
export function deliveryLookupWarning(input: {
  needsPositions: boolean;
  geocoder: Geocoder | undefined;
  config: Pick<AddressLookupConfig, 'MAPBOX_TOKEN' | 'MAPBOX_STORED_LOOKUPS'>;
}): string | undefined {
  if (!input.needsPositions || input.geocoder !== undefined) return undefined;
  const lead =
    'Delivery orders will be refused: the delivery area needs each address placed on the map';
  if (input.config.MAPBOX_TOKEN === undefined)
    return `${lead}, and the hub has no Mapbox key (MAPBOX_TOKEN). Add the key and MAPBOX_STORED_LOOKUPS=on to the hub settings, then restart the hub.`;
  if (input.config.MAPBOX_STORED_LOOKUPS !== 'on')
    return `${lead}, and stored address lookups are off. Set MAPBOX_STORED_LOOKUPS=on in the hub settings, then restart the hub.`;
  return `${lead}, and address lookups are not available on this hub.`;
}

/**
 * N-9 (review B5, improvement 11): the key the hub uses for paid stored lookups is the very
 * string screens are handed for the map. Undefined when they differ or nothing is stored.
 */
export function sharedTokenWarning(
  config: Pick<AddressLookupConfig, 'MAPBOX_TOKEN' | 'MAPBOX_STORED_LOOKUPS'>,
  mapToken: string | undefined,
): string | undefined {
  if (config.MAPBOX_STORED_LOOKUPS !== 'on' || config.MAPBOX_TOKEN === undefined) return undefined;
  if (mapToken !== config.MAPBOX_TOKEN) return undefined;
  return 'The Mapbox key the hub uses for paid stored lookups (MAPBOX_TOKEN) is also the key sent to screens for the map, so anyone who opens the map can copy it. Make a separate URL-restricted public key and set it as MAPBOX_PUBLIC_TOKEN.';
}

/**
 * Run once when the hub starts: a warning line in the log for each problem, and the delivery
 * one also as a Support incident (the back office's Support tab, managers and the owner),
 * cleared on a later start once it is fixed. Never throws for the incident list.
 */
export async function checkAddressLookups(input: {
  config: AddressLookupConfig;
  geocoder: Geocoder | undefined;
  mapToken: string | undefined;
  /** The published menu's delivery area; undefined when nothing is published. */
  delivery: Pick<PublishedMenu['document']['delivery'], 'zones' | 'noDeliveryAreas'> | undefined;
  log: Pick<FastifyBaseLogger, 'warn'>;
  incidents?: {
    store: Pick<SupportIncidentStore, 'openFromMonitor' | 'resolveFromMonitor'>;
    locationId: string;
    now: Date;
  };
}): Promise<{ delivery: string | undefined; sharedToken: string | undefined }> {
  const delivery = deliveryLookupWarning({
    needsPositions: input.delivery !== undefined && deliveryAreaNeedsPositions(input.delivery),
    geocoder: input.geocoder,
    config: input.config,
  });
  const sharedToken = sharedTokenWarning(input.config, input.mapToken);
  if (delivery !== undefined) input.log.warn(delivery);
  if (sharedToken !== undefined) input.log.warn(sharedToken);
  const incidents = input.incidents;
  if (incidents !== undefined) {
    try {
      if (delivery !== undefined)
        await incidents.store.openFromMonitor(
          incidents.locationId,
          DELIVERY_LOOKUP_CHECK_ID,
          'warning',
          delivery,
          incidents.now,
        );
      else
        await incidents.store.resolveFromMonitor(
          incidents.locationId,
          DELIVERY_LOOKUP_CHECK_ID,
          incidents.now,
        );
    } catch {
      input.log.warn('The delivery lookup warning could not be written to the Support list');
    }
  }
  return { delivery, sharedToken };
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
