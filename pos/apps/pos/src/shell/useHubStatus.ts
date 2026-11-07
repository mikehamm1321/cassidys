import { useEffect, useState } from 'react';
import type { StatusState } from '@cassidys/ui';
import { fetchHubStatus } from '../api';

/** How often the header asks the hub whether it is there. */
export const HUB_POLL_MS = 10_000;

/** The hub light: `GET /v1/health` now and every 10 s (BLUEPRINT §13.1 #4). */
export function useHubStatus(): StatusState {
  const [state, setState] = useState<StatusState>('unknown');
  useEffect(() => {
    let cancelled = false;
    const probe = () => {
      void fetchHubStatus().then((next) => {
        if (!cancelled) setState(next);
      });
    };
    probe();
    const timer = setInterval(probe, HUB_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  return state;
}
