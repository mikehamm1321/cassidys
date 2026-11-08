import { useEffect, useState } from 'react';
import type { PrintingHealth } from '@cassidys/contracts';
import { getPrintingHealth } from '../api/printing';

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
      pending: AbortController | undefined;
    const probe = async () => {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => {
        controller.abort();
      }, 5000);
      try {
        const next = await getPrintingHealth(controller.signal);
        if (!cancelled) setStatus(next);
      } catch {
        if (!cancelled)
          setStatus((previous) => ({
            ...previous,
            state: 'unknown',
            message: 'Printer status unavailable; check the hub connection',
          }));
      } finally {
        clearTimeout(timeout);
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
