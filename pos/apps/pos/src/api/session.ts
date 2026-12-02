/**
 * Credentials this terminal holds for the hub (M3-T02 auth, M3-T06 shell).
 * The device token lives in localStorage: pairing is per terminal and
 * survives restarts. The staff token lives in sessionStorage: it ends with
 * the tab, and the hub ends it earlier on inactivity. Neither is ever logged,
 * shown or sent anywhere but the hub.
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';
const STAFF_KEY = 'cassidys.pos.staffToken';

function read(storage: Storage | undefined, key: string): string | undefined {
  try {
    const value = storage?.getItem(key);
    return value === null || value === undefined || value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

function write(storage: Storage | undefined, key: string, value: string | undefined): void {
  try {
    if (value === undefined) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    // Locked-down kiosks may refuse storage; the session then lasts one page load.
  }
}

const local = (): Storage | undefined =>
  typeof localStorage === 'undefined' ? undefined : localStorage;
const session = (): Storage | undefined =>
  typeof sessionStorage === 'undefined' ? undefined : sessionStorage;

export const deviceToken = (): string | undefined => read(local(), DEVICE_KEY);
export const setDeviceToken = (token: string | undefined): void => {
  write(local(), DEVICE_KEY, token);
};
export const staffToken = (): string | undefined => read(session(), STAFF_KEY);
export const setStaffToken = (token: string | undefined): void => {
  write(session(), STAFF_KEY, token);
};

/** Headers every hub request carries: the paired device and, once signed in, the bearer token. */
export function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const device = deviceToken();
  const staff = staffToken();
  if (device !== undefined) headers['x-device-token'] = device;
  if (staff !== undefined) headers['authorization'] = `Bearer ${staff}`;
  return headers;
}

const signedOutListeners = new Set<(reason: string) => void>();

/** The API layer calls this on a 401 so the shell can return to the PIN screen. */
export function signalSignedOut(reason: string): void {
  setStaffToken(undefined);
  for (const listener of signedOutListeners) listener(reason);
}

export function onSignedOut(listener: (reason: string) => void): () => void {
  signedOutListeners.add(listener);
  return () => {
    signedOutListeners.delete(listener);
  };
}
