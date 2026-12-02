import { useEffect, useRef } from 'react';

/** A key as the pads read it: the pad's own React event or the page's. */
export interface PadKey {
  key: string;
  preventDefault: () => void;
}

/**
 * Sends keys pressed anywhere on the page to a pad (PinPad, Numpad) while `enabled`, for
 * screens where that pad is the only thing to type: tapping a name, a heading or the
 * background must not make a typed PIN or pairing code go nowhere. Keys the pad handled
 * itself are not counted twice, text fields keep their typing, and shortcuts with Ctrl,
 * Alt or Meta are never taken.
 */
export function usePageKeys(enabled: boolean, onKey: (event: PadKey) => void): void {
  // The latest handler, for the listener that is added once.
  const handler = useRef(onKey);
  handler.current = onKey;
  useEffect(() => {
    if (!enabled) return undefined;
    const onPageKey = (event: KeyboardEvent) => {
      // A key the pad handled itself (React runs first) is already defaultPrevented.
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      handler.current(event);
    };
    window.addEventListener('keydown', onPageKey);
    return () => {
      window.removeEventListener('keydown', onPageKey);
    };
  }, [enabled]);
}
