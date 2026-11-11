import type { StatusState } from '@cassidys/ui';
import { ApiError, request } from './request';

/**
 * Hub-wide reads that are not about one order: the health probe behind the
 * header's hub light and the shop's name for the header.
 */

export interface HubProbe {
  /** ok → `ok`; any non-2xx → `degraded`; no answer at all → `down`. */
  hub: StatusState;
  /**
   * The shop's internet as the hub sees it (BLUEPRINT §5.2): up → `ok`, down → `down`;
   * unknown, not checked, an older hub, or no hub answer → `unknown`.
   */
  internet: StatusState;
}

export async function fetchHubStatus(): Promise<HubProbe> {
  try {
    const res = await request<{ status: string; internet?: string }>('GET', '/v1/health');
    const internet =
      res.internet === 'up' ? 'ok' : res.internet === 'down' ? 'down' : ('unknown' as const);
    return { hub: 'ok', internet };
  } catch (error) {
    return {
      hub: error instanceof ApiError && error.status === 0 ? 'down' : 'degraded',
      internet: 'unknown',
    };
  }
}

interface HealthResponse {
  status: string;
  location?: { id: string; name: string };
  cardPayments?: boolean;
  onlineOrdering?: boolean;
}

export interface HubLocation {
  id: string;
  name: string;
  /** The hub has card-present payments configured (an older hub without the flag: no). */
  cardPayments: boolean;
  /** The hub takes orders from the shop's website (an older hub without the flag: no). */
  onlineOrdering: boolean;
}

/** The shop (id for realtime topics, name for headers) from the hub's health probe. */
export async function fetchLocation(): Promise<HubLocation | undefined> {
  try {
    const res = await request<HealthResponse>('GET', '/v1/health');
    if (res.location === undefined) return undefined;
    const name = res.location.name.trim();
    return {
      id: res.location.id,
      name: name === '' ? res.location.id : name,
      cardPayments: res.cardPayments === true,
      onlineOrdering: res.onlineOrdering === true,
    };
  } catch {
    return undefined;
  }
}

export async function fetchLocationName(): Promise<string | undefined> {
  return (await fetchLocation())?.name;
}
