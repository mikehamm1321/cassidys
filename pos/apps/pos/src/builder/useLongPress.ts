import { useRef, type PointerEvent as ReactPointerEvent, type MouseEvent } from 'react';

export const LONG_PRESS_MS = 400;

export interface LongPressHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
}

export interface LongPress {
  /** Spread on the element that wraps the tile. */
  handlers: LongPressHandlers;
  /** Call from the tile's press handler: true when the press was a long one and the tap must be ignored. */
  consume: () => boolean;
}

/**
 * Hold for LONG_PRESS_MS to fire `onLongPress`; a shorter hold is an ordinary
 * tap and the following click goes through. Right-click (mouse users) fires it
 * too. BLUEPRINT §13.1: no hover-only affordances, so the caller also shows a
 * visible "…" button for the same action.
 */
export function useLongPress(onLongPress: () => void, delayMs = LONG_PRESS_MS): LongPress {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);

  const clear = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    clear();
    fired.current = false;
    timer.current = setTimeout(() => {
      timer.current = null;
      fired.current = true;
      onLongPress();
    }, delayMs);
  };

  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    clear();
    fired.current = true;
    onLongPress();
  };

  return {
    handlers: {
      onPointerDown,
      onPointerUp: clear,
      onPointerLeave: clear,
      onPointerCancel: clear,
      onContextMenu,
    },
    consume: () => {
      const was = fired.current;
      fired.current = false;
      return was;
    },
  };
}
