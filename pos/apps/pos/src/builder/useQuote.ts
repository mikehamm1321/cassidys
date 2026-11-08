import { useEffect, useRef, useState } from 'react';
import type { CartLine, QuoteOk, QuoteResult } from '@cassidys/contracts';
import { isHubAway } from '../sync/orderClient';

export const QUOTE_DEBOUNCE_MS = 150;

export interface QuoteState {
  /** A change is waiting for the hub; Done stays disabled until it answers. */
  readonly pending: boolean;
  /** The latest successful quote, kept on screen (dimmed) while the next one is pending. */
  readonly ok: QuoteOk | null;
  /** Messages from the latest failed quote; empty when the latest quote was ok. */
  readonly errors: readonly string[];
  /** The hub did not answer the latest quote: nothing wrong with the pizza, no price yet (M3-T13). */
  readonly hubAway: boolean;
  /** Only eligibility/minimum errors: the meal can be saved in an incomplete delivery draft. */
  readonly deliveryIncomplete: boolean;
}

/**
 * Debounced live price (BLUEPRINT §13.3: totals always come from /orders/quote).
 * Every change to the line restarts a short timer; when it fires the caller's
 * `quote` runs with the one-line cart. Answers to older lines are ignored.
 */
export function useQuote(
  line: CartLine,
  quote: (line: CartLine) => Promise<QuoteResult>,
  delayMs = QUOTE_DEBOUNCE_MS,
): QuoteState {
  const [state, setState] = useState<QuoteState>({
    pending: true,
    ok: null,
    errors: [],
    hubAway: false,
    deliveryIncomplete: false,
  });
  const sequence = useRef(0);
  const quoteRef = useRef(quote);
  useEffect(() => {
    quoteRef.current = quote;
  }, [quote]);

  const key = JSON.stringify(line);
  useEffect(() => {
    sequence.current += 1;
    const mine = sequence.current;
    setState((prev) => (prev.pending ? prev : { ...prev, pending: true }));
    const timer = setTimeout(() => {
      const settle = (next: Omit<QuoteState, 'pending'>) => {
        if (sequence.current === mine) setState({ ...next, pending: false });
      };
      quoteRef.current(JSON.parse(key) as CartLine).then(
        (result) => {
          if (result.ok)
            settle({ ok: result, errors: [], hubAway: false, deliveryIncomplete: false });
          else
            setState((prev) =>
              sequence.current === mine
                ? {
                    pending: false,
                    ok: prev.ok,
                    errors: result.errors.map((e) => e.message),
                    hubAway: false,
                    deliveryIncomplete:
                      result.errors.length > 0 &&
                      result.errors.every((error) =>
                        ['OUT_OF_ZONE', 'DELIVERY_UNRESOLVED', 'BELOW_DELIVERY_MINIMUM'].includes(
                          error.code,
                        ),
                      ),
                  }
                : prev,
            );
        },
        (reason: unknown) => {
          if (isHubAway(reason)) {
            setState((prev) =>
              sequence.current === mine
                ? { pending: false, ok: null, errors: [], hubAway: true, deliveryIncomplete: false }
                : prev,
            );
            return;
          }
          const detail = reason instanceof Error ? reason.message : 'no answer from the hub';
          setState((prev) =>
            sequence.current === mine
              ? {
                  pending: false,
                  ok: prev.ok,
                  errors: [`Could not price this pizza (${detail}).`],
                  hubAway: false,
                  deliveryIncomplete: false,
                }
              : prev,
          );
        },
      );
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [key, delayMs]);

  return state;
}
