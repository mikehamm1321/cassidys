import { useCallback, useSyncExternalStore } from 'react';

/**
 * The arrival sound switch belongs to this terminal, not to a person: a kitchen screen turns
 * it off once and it stays off for everyone who signs in there. Kept in localStorage beside
 * the device token (api/session.ts), which is how this terminal remembers its pairing. On by
 * default; a kiosk that refuses storage gets the default.
 */
export const SOUND_KEY = 'cassidys.pos.arrivalSound';

const listeners = new Set<() => void>();
/** Only used when storage refuses a write. */
let memory: boolean | undefined;

function read(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

function write(on: boolean): void {
  try {
    if (on) localStorage.removeItem(SOUND_KEY);
    else localStorage.setItem(SOUND_KEY, 'off');
    memory = undefined;
  } catch {
    // Storage refused: the switch lasts until the page reloads.
    memory = on;
  }
  for (const listener of listeners) listener();
}

const snapshot = (): boolean => memory ?? read();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The terminal's arrival sound switch, shared by every component that shows it. */
export function useArrivalSound(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, snapshot, () => true);
  const set = useCallback((next: boolean) => {
    write(next);
  }, []);
  return [on, set];
}
