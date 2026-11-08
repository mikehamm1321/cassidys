import { DispatchRunDetailSchema, DispatchSavedSchema } from '@cassidys/contracts';
import { RealtimeClient } from '@cassidys/realtime';
import type { SavedChange } from './pending';

export const DEVICE = 'cassidys.driver.device';
export const STAFF = 'cassidys.driver.staff';
export const SIGNED_OUT = 'driver-signed-out';
export interface Session {
  sessionId: string;
  deviceId: string;
  locationId: string;
  employee: { id: string; displayName: string };
  permissions: string[];
  idleTimeoutSeconds: number;
}
export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  key?: string,
): Promise<T> {
  if (!path.startsWith('/v1/')) throw new Error('Only same-origin hub paths are permitted');
  const device = localStorage.getItem(DEVICE),
    staff = sessionStorage.getItem(STAFF);
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(device ? { 'x-device-token': device } : {}),
        ...(staff ? { authorization: `Bearer ${staff}` } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new HubError(0, 'NETWORK', 'Cannot reach the hub. Reconnect and retry.', true);
  }
  // Do not let an old request lock a different, newly signed-in staff member.
  if (
    [401, 403].includes(response.status) &&
    !['/v1/auth/pin', '/v1/devices/register'].includes(path) &&
    staff === sessionStorage.getItem(STAFF)
  ) {
    try {
      sessionStorage.removeItem(STAFF);
    } finally {
      window.dispatchEvent(new Event(SIGNED_OUT));
    }
  }
  if (response.status === 204) return undefined as T;
  let value: { error?: { code?: string; message?: string; retryable?: boolean } };
  try {
    value = (await response.json()) as typeof value;
  } catch {
    throw new HubError(
      502,
      'UNREADABLE_RESPONSE',
      'Hub reply could not be read. Retry to confirm.',
      true,
    );
  }
  if (!response.ok)
    throw new HubError(
      response.status,
      value.error?.code ?? 'UNKNOWN',
      value.error?.message ?? 'Hub request failed.',
      value.error?.retryable ?? response.status >= 500,
    );
  return value as T;
}
export async function mine() {
  const value = await request<{ active: unknown }>('GET', '/v1/dispatch/mine');
  return DispatchRunDetailSchema.nullable().parse(value.active);
}
export async function send(saved: SavedChange) {
  return DispatchSavedSchema.parse(
    await request('POST', '/v1/dispatch/commands', saved.command, saved.key),
  );
}
export function feed(
  locationId: string,
  changed: () => void,
  status: (connected: boolean) => void,
  prefixes: readonly ('dispatch' | 'money')[] = ['dispatch'],
): Pick<RealtimeClient, 'close'> {
  const client = new RealtimeClient({
    reconnect: true,
    url: async () => {
      const { ticket } = await request<{ ticket: string }>('POST', '/v1/auth/ws-ticket');
      const url = new URL('/v1/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('ticket', ticket);
      return url.toString();
    },
    onResync: changed,
    onSubscribed: changed,
    onStatus: (state) => {
      status(state === 'open');
      if (state === 'open') changed();
    },
  });
  for (const prefix of prefixes) client.subscribe(`${prefix}.${locationId}`, changed);
  client.connect();
  return client;
}
