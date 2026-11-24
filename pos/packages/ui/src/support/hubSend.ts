import type { SupportSend } from './reporter';

/**
 * Support S0: the `send` most apps hand the reporter. It posts to the hub on the page's own
 * origin with the device token header and nothing else (no staff token: the routes take a
 * paired device, nobody needs to be signed in). A screen not paired yet sends nothing and
 * answers status 0, which the reporter treats like a hub it cannot reach.
 */
export interface HubSendOptions {
  /** The app's own reader of its device token. */
  deviceToken: () => string | undefined;
  /** Tests hand in a fake. */
  fetch?: (url: string, init: RequestInit) => Promise<{ status: number }>;
  timeoutMs?: number;
}

export function createHubSend(options: HubSendOptions): SupportSend {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return async (path, body, { keepalive }) => {
    let token: string | undefined;
    try {
      token = options.deviceToken();
    } catch {
      token = undefined;
    }
    if (token === undefined || token === '') return { status: 0 };
    const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-device-token': token },
      body: JSON.stringify(body),
      keepalive,
      cache: 'no-store',
      credentials: 'same-origin',
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
      init.signal = AbortSignal.timeout(timeoutMs);
    const res = await doFetch(path, init);
    return { status: res.status };
  };
}

/**
 * The version a screen reports: the app's package version plus the content hash Vite puts in
 * the entry script's name (`index-B1x2Yz9a.js`), so two builds of the same version differ.
 * In development there is no hash and the package version alone is used.
 */
export function buildVersion(packageVersion: string, moduleUrl: string): string {
  const base = packageVersion.trim() === '' ? 'unknown' : packageVersion.trim();
  let hash: string | undefined;
  try {
    const path = new URL(moduleUrl).pathname;
    hash = /-([A-Za-z0-9_-]{6,16})\.js$/.exec(path)?.[1];
  } catch {
    hash = undefined;
  }
  const version = hash === undefined ? base : `${base}+${hash}`;
  return version.slice(0, 40);
}
