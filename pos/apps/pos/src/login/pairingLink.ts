const LINK = /^#pair=(\d{6})$/;

/**
 * A pairing code handed over in the address, after the `#` (`/pos/#pair=123456`): the home
 * launcher opens the POS this way so nobody types a code. A browser never sends that part
 * of an address to a server. The code is the same one-time, ten-minute code a person would
 * type, and it is taken out of the address (and the history entry) as soon as it is read,
 * whether or not it is used.
 */
export function takePairingCode(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const hash = window.location.hash;
  if (!hash.startsWith('#pair=')) return undefined;
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search,
  );
  return LINK.exec(hash)?.[1];
}
