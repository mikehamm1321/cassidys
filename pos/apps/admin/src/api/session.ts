/**
 * Credentials this browser holds for the hub (M3-T02 auth, used by the admin
 * console). The device token lives in localStorage: pairing is per machine
 * and survives restarts. The staff token lives in sessionStorage: it ends
 * with the tab, and the hub ends it earlier on inactivity. Neither is ever
 * logged or shown.
 */
const DEVICE_KEY = 'cassidys.admin.deviceToken';
const STAFF_KEY = 'cassidys.admin.staffToken';

function read(storage: Storage | undefined, key: string): string | undefined {
  try {
    const v = storage?.getItem(key);
    return v === null || v === undefined || v === '' ? undefined : v;
  } catch {
    return undefined;
  }
}
function write(storage: Storage | undefined, key: string, value: string | undefined): void {
  try {
    if (value === undefined) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    // Private windows and locked-down kiosks may refuse storage; the session then lasts one page load.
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

/** The API layer calls this on a 401 so the shell can show the sign-in screen. */
export function signalSignedOut(reason: string): void {
  setStaffToken(undefined);
  for (const fn of signedOutListeners) fn(reason);
}

export function onSignedOut(fn: (reason: string) => void): () => void {
  signedOutListeners.add(fn);
  return () => {
    signedOutListeners.delete(fn);
  };
}
