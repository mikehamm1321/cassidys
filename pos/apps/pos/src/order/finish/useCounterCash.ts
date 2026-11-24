import { useEffect, useState } from 'react';
import { getOrderTenders } from '../../api';

/**
 * Q-83: whether the counter may take cash for this order, as the hub says
 * (`counterCashAllowed`, the payment's own check). Asked only when `ask` (a delivery the hub
 * has in full); undefined until it answers, when it does not answer, or when an older hub
 * does not say. The caller then offers what it offered before: Credit only for a delivery.
 */
export function useCounterCash(
  orderId: string,
  revision: number | null,
  ask: boolean,
): boolean | undefined {
  const [answer, setAnswer] = useState<{ key: string; allowed: boolean | undefined } | null>(null);
  const key = `${orderId}:${String(revision)}`;
  useEffect(() => {
    if (!ask) return;
    let live = true;
    getOrderTenders(orderId).then(
      (list) => {
        const sent = (list as { counterCashAllowed?: unknown }).counterCashAllowed;
        if (live) setAnswer({ key, allowed: typeof sent === 'boolean' ? sent : undefined });
      },
      () => {
        if (live) setAnswer({ key, allowed: undefined });
      },
    );
    return () => {
      live = false;
    };
  }, [ask, orderId, key]);
  // An answer for an older revision of the order is not used.
  return ask && answer?.key === key ? answer.allowed : undefined;
}
