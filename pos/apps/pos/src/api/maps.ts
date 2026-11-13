import { useContext } from 'react';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import { MapConfigResponseSchema, type MapConfigResponse } from '@cassidys/contracts';
import { getPublishedMenu } from './menu';
import { request } from './request';
import type { DeliveryZone } from '../maps/types';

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

/**
 * The delivery zones to draw, from the published menu, when the screen was not handed them.
 * Only asked for when there is a map to draw on; a failure draws no zones.
 */
export function usePublishedZones(enabled: boolean): readonly DeliveryZone[] {
  const query = useQuery(
    {
      queryKey: MAP_ZONES_KEY,
      queryFn: () =>
        getPublishedMenu().then(
          (menu) => menu.document.delivery.zones,
          () => [] as DeliveryZone[],
        ),
      enabled,
      staleTime: KEEP_MS,
      retry: false,
      refetchOnWindowFocus: false,
    },
    useClient(),
  );
  return query.data ?? [];
}
