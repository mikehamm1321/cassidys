import { useCallback, useEffect, useState } from 'react';
import { getCustomerCredits } from '../api/customer-credits';

/**
 * What the customer's file holds, by the hub's own read (ADR-0019). `none`: no customer from
 * the file, or the read failed (the hub away, an error): customer credit is then not offered.
 */
export type FileCredit =
  { state: 'reading' } | { state: 'known'; balanceCents: number } | { state: 'none' };

/**
 * Reads the credit on the order's customer's file when a pay sheet opens, and again each
 * time `asked` goes up (after a refusal, or a press that had to be sent again). `customerId`
 * undefined (no customer from the file, the hub away, changes still queued): nothing is read.
 * `use` takes the balance the hub answered with a payment by credit.
 */
export function useFileCredit(
  customerId: string | undefined,
  asked: number,
): { credit: FileCredit; use: (balanceCents: number) => void } {
  const [credit, setCredit] = useState<FileCredit>(
    customerId === undefined ? { state: 'none' } : { state: 'reading' },
  );
  useEffect(() => {
    if (customerId === undefined) {
      setCredit({ state: 'none' });
      return;
    }
    setCredit({ state: 'reading' });
    const controller = new AbortController();
    let live = true;
    getCustomerCredits(customerId, controller.signal).then(
      (read) => {
        if (!live) return;
        setCredit(
          read.customerId === customerId
            ? { state: 'known', balanceCents: read.balanceCents }
            : { state: 'none' },
        );
      },
      () => {
        if (live) setCredit({ state: 'none' });
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [customerId, asked]);
  const use = useCallback((balanceCents: number) => {
    setCredit({ state: 'known', balanceCents });
  }, []);
  return { credit, use };
}
