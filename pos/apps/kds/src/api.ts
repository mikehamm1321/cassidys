import { RealtimeClient } from '@cassidys/realtime';

export interface Session {
  employee: { id: string; displayName: string };
  permissions: string[];
  idleTimeoutSeconds: number;
}
export const DEVICE = 'cassidys.kds.device';
export const STAFF = 'cassidys.kds.staff';
export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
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
  const device = localStorage.getItem(DEVICE),
    staff = sessionStorage.getItem(STAFF);
  let response: Response;
  try {
    response = await fetch(path, {
      method,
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
    throw new HubError(0, 'NETWORK', 'Cannot reach the hub. Check the network and retry.');
  }
  if (response.status === 204) return undefined as T;
  let value: { error?: { code?: string; message?: string } };
  try {
    value = (await response.json()) as typeof value;
  } catch {
    throw new HubError(
      502,
      'UNREADABLE_RESPONSE',
      response.ok
        ? 'Hub reply could not be read. Retry to confirm the action.'
        : 'Hub unavailable. Check the connection and retry.',
    );
  }
  if (!response.ok) {
    if (response.status === 401 && path !== '/v1/auth/pin' && path !== '/v1/devices/register') {
      sessionStorage.removeItem(STAFF);
      window.dispatchEvent(new Event('kds-signed-out'));
    }
    throw new HubError(
      response.status,
      value.error?.code ?? 'UNKNOWN',
      value.error?.message ?? `Hub error ${response.status}`,
    );
  }
  return value as T;
}
export function feed(station: string, changed: () => void, status: (connected: boolean) => void) {
  const client = new RealtimeClient({
    reconnect: true,
    onResync: changed,
    url: async () => {
      const { ticket } = await request<{ ticket: string }>('POST', '/v1/auth/ws-ticket');
      const url = new URL('/v1/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('ticket', ticket);
      return url.toString();
    },
    onStatus: (state) => {
      status(state === 'open');
      if (state === 'open') changed();
    },
  });
  client.subscribe(`kitchen.${station}`, changed);
  client.connect();
  return client;
}
