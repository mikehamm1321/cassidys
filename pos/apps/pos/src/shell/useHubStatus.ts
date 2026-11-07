import { useEffect, useState } from 'react';
import type { StatusState } from '@cassidys/ui';
import { fetchHubStatus } from '../api';

/** How often the header asks the hub whether it is there. */
export const HUB_POLL_MS = 10_000;

export interface HubStatus {
  state: StatusState;
  /** Counts completed probes, so effects can run once per poll (the outbox drains on it). */
  probes: number;
}

/** The hub light: `GET /v1/health` now and every 10 s (BLUEPRINT §13.1 #4). */
export function useHubStatus(): HubStatus {
  const [status, setStatus] = useState<HubStatus>({ state: 'unknown', probes: 0 });
  useEffect(() => {
    let cancelled = false;
    const probe = () => {
      void fetchHubStatus().then((next) => {
        if (!cancelled) setStatus((prev) => ({ state: next, probes: prev.probes + 1 }));
      });
    };
    probe();
    const timer = setInterval(probe, HUB_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  return status;
}
