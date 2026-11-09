import type { StatusState } from '@cassidys/ui';
import { ApiError, request } from './request';

/**
 * Hub-wide reads that are not about one order: the health probe behind the
 * header's hub light and the shop's name for the header.
 */

/** ok → `ok`; any non-2xx → `degraded`; no answer at all → `down`. */
export async function fetchHubStatus(): Promise<StatusState> {
  try {
    await request<{ status: string }>('GET', '/v1/health');
    return 'ok';
  } catch (error) {
    return error instanceof ApiError && error.status === 0 ? 'down' : 'degraded';
  }
}

interface HealthResponse {
  status: string;
  location?: { id: string; name: string };
  cardPayments?: boolean;
}

export interface HubLocation {
  id: string;
  name: string;
  /** The hub has card-present payments configured (an older hub without the flag: no). */
  cardPayments: boolean;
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
    };
  } catch {
    return undefined;
  }
}

export async function fetchLocationName(): Promise<string | undefined> {
  return (await fetchLocation())?.name;
}
