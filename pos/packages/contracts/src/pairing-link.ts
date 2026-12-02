/**
 * A pairing code handed to a screen in its address, after the `#`:
 * `/pos/#pair=123456`, `/admin/#reports&pair=123456`. The home launcher and the POS's Back
 * office button open a screen this way so nobody types a code. A browser never sends that
 * part of an address to a server. The code is the same one-time code a person would type.
 */
const PAIR = 'pair=';

/** The address part for a code, to put after a screen's address. */
export function pairingLinkHash(code: string, hash = ''): string {
  return hash === '' || hash === '#' ? `#${PAIR}${code}` : `${hash}&${PAIR}${code}`;
}

/**
 * Splits a `location.hash`: the six-digit code if it holds one, and the hash without any
 * `pair=` part (whether or not that part was a usable code).
 */
export function splitPairingHash(hash: string): { code: string | undefined; rest: string } {
  const parts = hash.replace(/^#/, '').split('&');
  const pair = parts.find((part) => part.startsWith(PAIR));
  if (pair === undefined) return { code: undefined, rest: hash };
  const value = pair.slice(PAIR.length);
  const others = parts.filter((part) => !part.startsWith(PAIR) && part !== '');
  return {
    code: /^\d{6}$/.test(value) ? value : undefined,
    rest: others.length > 0 ? `#${others.join('&')}` : '',
  };
}

/** The parts of a browser `window` this needs (so the package stays free of DOM types). */
export interface PairingLinkWindow {
  location: { hash: string; pathname: string; search: string };
  history: { state: unknown; replaceState(data: unknown, unused: string, url: string): void };
}

/**
 * Reads the code from the address and takes it out of the address (and the history entry)
 * at once, whether or not it will be used. Nothing when the address holds none.
 */
export function takePairingCode(win: PairingLinkWindow): string | undefined {
  const { code, rest } = splitPairingHash(win.location.hash);
  if (rest === win.location.hash) return undefined;
  win.history.replaceState(
    win.history.state,
    '',
    win.location.pathname + win.location.search + rest,
  );
  return code;
}
