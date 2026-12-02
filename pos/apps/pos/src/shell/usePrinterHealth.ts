import { useEffect, useState } from 'react';
import type { PrintingHealth } from '@cassidys/contracts';
import { getPrintingHealth } from '../api/printing';
import { HEALTH_TIMEOUT_MS, deadline, type Deadline } from '../api/request';

type Status = Pick<PrintingHealth, 'state' | 'message' | 'queued' | 'attention'>;
const unknown: Status = {
  state: 'unknown',
  message: 'Printer status unavailable',
  queued: 0,
  attention: 0,
};
export function usePrinterHealth(active: boolean): Status {
  const [status, setStatus] = useState<Status>(unknown);
  useEffect(() => {
    if (!active) {
      setStatus(unknown);
      return;
    }
    let cancelled = false,
      pending: Deadline | undefined;
    const probe = async () => {
      if (pending) return;
      const limit = deadline(HEALTH_TIMEOUT_MS);
      pending = limit;
      try {
        const next = await getPrintingHealth(limit.signal);
        if (!cancelled) setStatus(next);
      } catch {
        if (!cancelled)
          setStatus((previous) => ({
            ...previous,
            state: 'unknown',
            message: 'Printer status unavailable; check the hub connection',
          }));
      } finally {
        limit.done();
        pending = undefined;
      }
    };
    void probe();
    const timer = setInterval(() => {
      void probe();
    }, 10000);
    return () => {
      cancelled = true;
      pending?.abort();
      clearInterval(timer);
    };
  }, [active]);
  return status;
}
