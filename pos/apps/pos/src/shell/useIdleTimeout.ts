import { useEffect, useRef } from 'react';

const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'touchstart'] as const;

/**
 * Calls `onIdle` after `seconds` without a pointer or key event. The hub ends
 * the staff session after the same interval (`idleTimeoutSeconds` from the
 * login response), so the terminal locks itself at the moment the token would
 * stop working instead of failing on the next tap. Pass undefined when nobody
 * is signed in.
 */
export function useIdleTimeout(seconds: number | undefined, onIdle: () => void): void {
  const handler = useRef(onIdle);
  useEffect(() => {
    handler.current = onIdle;
  }, [onIdle]);

  useEffect(() => {
    if (seconds === undefined) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        handler.current();
      }, seconds * 1000);
    };
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, arm, { passive: true });
    arm();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, arm);
    };
  }, [seconds]);
}
