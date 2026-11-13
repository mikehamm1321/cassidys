import { useContext } from 'react';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import { MapConfigResponseSchema, type MapConfigResponse } from '@cassidys/contracts';
import { getPublishedMenu } from './menu';
import { request } from './request';
import type { DeliveryZone, NoDeliveryArea } from '../maps/types';

/** ADR-0016: GET /v1/map-config. Only a Mapbox public (`pk.`) token passes the schema. */
export async function fetchMapConfig(): Promise<MapConfigResponse> {
  return MapConfigResponseSchema.parse(await request('GET', '/v1/map-config'));
}

export const NO_MAP: MapConfigResponse = { map: null, shop: null };
export const MAP_CONFIG_KEY = ['map-config'] as const;
export const MAP_ZONES_KEY = ['map-zones'] as const;
/** Ask again at most this often; a failure waits as long, so there is no retry loop. */
const KEEP_MS = 10 * 60_000;

// Screens rendered outside the app's provider (tests, a lone sheet) still share one cache.
let fallbackClient: QueryClient | undefined;
function useClient() {
  const client = useContext(QueryClientContext);
  if (client) return client;
  fallbackClient ??= new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  return fallbackClient;
}

/**
 * The map settings, or `undefined` while the first answer is on its way. Any failure is
 * "no map": the screens keep their lists and never show an error for it.
 */
export function useMapConfig(): MapConfigResponse | undefined {
  const query = useQuery(
    {
      queryKey: MAP_CONFIG_KEY,
      queryFn: () => fetchMapConfig().catch(() => NO_MAP),
      staleTime: KEEP_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    useClient(),
  );
  return query.data;
}

/** What the published menu says to draw: the zones and the shapes cut out of them. */
export interface PublishedDeliveryArea {
  zones: readonly DeliveryZone[];
  /** ADR-0017. Empty for a menu without the field. */
  noDeliveryAreas: readonly NoDeliveryArea[];
}
const NOTHING_TO_DRAW: PublishedDeliveryArea = { zones: [], noDeliveryAreas: [] };

/**
 * The delivery area to draw, from the published menu, when the screen was not handed it.
 * Only asked for when there is a map to draw on; a failure draws nothing.
 */
export function usePublishedDeliveryArea(enabled: boolean): PublishedDeliveryArea {
  const query = useQuery(
    {
      queryKey: MAP_ZONES_KEY,
      queryFn: () =>
        getPublishedMenu().then(
          (menu): PublishedDeliveryArea => ({
            zones: menu.document.delivery.zones,
            noDeliveryAreas: menu.document.delivery.noDeliveryAreas ?? [],
          }),
          () => NOTHING_TO_DRAW,
        ),
      enabled,
      staleTime: KEEP_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    useClient(),
  );
  return query.data ?? NOTHING_TO_DRAW;
}
