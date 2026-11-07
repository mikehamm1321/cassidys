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
}

/** The shop's name from the hub's health probe, or undefined when the hub is away. */
export async function fetchLocationName(): Promise<string | undefined> {
  try {
    const res = await request<HealthResponse>('GET', '/v1/health');
    const name = res.location?.name.trim();
    return name === undefined || name === '' ? undefined : name;
  } catch {
    return undefined;
  }
}
