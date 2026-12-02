import { useEffect, useState } from 'react';
import { MapConfigResponseSchema, type MapConfigResponse } from '@cassidys/contracts';
import { request } from './menu-admin';

/** ADR-0016: GET /v1/map-config. Only a Mapbox public (`pk.`) token passes the schema. */
export async function getMapConfig(): Promise<MapConfigResponse> {
  return MapConfigResponseSchema.parse(await request<unknown>('GET', '/v1/map-config'));
}

export const NO_MAP: MapConfigResponse = { map: null, shop: null };

/**
 * The map settings, or `undefined` while the answer is on its way. Asked once per visit to
 * the section; any failure is "no map" and is never shown as an error: the section keeps
 * its lists. `given` (tests, a caller that already has it) is used as it is.
 */
export function useMapConfig(given?: MapConfigResponse): MapConfigResponse | undefined {
  const [config, setConfig] = useState<MapConfigResponse | undefined>(given);
  useEffect(() => {
    if (given !== undefined) {
      setConfig(given);
      return;
    }
    let cancelled = false;
    getMapConfig().then(
      (answer) => {
        if (!cancelled) setConfig(answer);
      },
      () => {
        if (!cancelled) setConfig(NO_MAP);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [given]);
  return config;
}
