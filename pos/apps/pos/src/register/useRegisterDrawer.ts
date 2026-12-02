import { useCallback, useEffect, useState } from 'react';
import { getRegister } from '../api/register';

/**
 * Whether this terminal has a cash drawer it can open (M6-T11): asked at sign-in, again
 * when `paused` ends (the manager may have just set it in the Print manager), and on
 * `refresh`. Failed reads retry after five seconds. Until the hub answers there is no
 * drawer: "No sale" needs the hub anyway.
 */
export function useRegisterDrawer(
  sessionId: string | undefined,
  paused: boolean,
): { ready: boolean; refresh: () => void } {
  const [ready, setReady] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (sessionId === undefined) {
      setReady(false);
      return;
    }
    if (paused) return;
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      void getRegister(controller.signal)
        .then((state) => {
          if (!controller.signal.aborted) setReady(state.drawer?.usable === true);
        })
        .catch(() => {
          // Keep what was known and recover without requiring a cashier to sign in again.
          if (!controller.signal.aborted) retry = setTimeout(read, 5000);
        });
    };
    read();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [sessionId, paused, version]);
  const refresh = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);
  return { ready, refresh };
}
