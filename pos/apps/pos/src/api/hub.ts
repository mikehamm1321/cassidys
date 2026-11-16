import type { StatusState } from '@cassidys/ui';
import { ApiError, HEALTH_TIMEOUT_MS, request } from './request';
import { rememberShopLocation } from '../shell/shopTime';

/**
 * Hub-wide reads that are not about one order: the health probe behind the
 * header's hub light and the shop's name for the header.
 */

export interface HubProbe {
  /**
   * 200 with `status: "ok"` → `ok`; any other answer (a 503 "degraded" while its database
   * is down, any non-2xx, a body that does not say ok) → `degraded`; no answer at all within
   * `HEALTH_TIMEOUT_MS` → `down`.
   */
  hub: StatusState;
  /**
   * The shop's internet as the hub sees it (BLUEPRINT §5.2): up → `ok`, down → `down`;
   * unknown, not checked, an older hub, or no hub answer → `unknown`.
   */
  internet: StatusState;
}

export async function fetchHubStatus(): Promise<HubProbe> {
  try {
    const res = await request<
      { status?: unknown; internet?: string; location?: unknown } | undefined
    >('GET', '/v1/health', { timeoutMs: HEALTH_TIMEOUT_MS });
    // Backlog 14: every screen has the shop's zone and business-day cutoff from the first probe.
    rememberShopLocation(res?.location);
    const internet =
      res?.internet === 'up' ? 'ok' : res?.internet === 'down' ? 'down' : ('unknown' as const);
    return { hub: res?.status === 'ok' ? 'ok' : 'degraded', internet };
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
    const res = await request<HealthResponse>('GET', '/v1/health', {
      timeoutMs: HEALTH_TIMEOUT_MS,
    });
    if (res.location === undefined) return undefined;
    rememberShopLocation(res.location);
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
