import { useEffect, useRef, useState } from 'react';
import type { DispatchBoard, RouteSuggestion } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { getRouteSuggestions } from '../api/route-suggestions';

export interface SuggestedSelection {
  orderId: string;
  expectedRevision: number;
}
const stopLabel = (stop: RouteSuggestion['stops'][number]) =>
  stop.displayNumber === null
    ? `Order ${stop.orderId.slice(-6)}`
    : `#${String(stop.displayNumber)}`;

/**
 * M5-T13: a quiet strip of suggested runs above the dispatch board. "Use" only fills the
 * board's selection; the dispatcher still chooses the driver and confirms the departure, so
 * nothing here can assign an order. Any failure (hub away, turned off, not set up) shows no
 * strip at all and the board works as before.
 */
export function RouteSuggestions({
  board,
  disabled,
  onUse,
}: {
  board: DispatchBoard | undefined;
  disabled: boolean;
  onUse: (selection: SuggestedSelection[]) => void;
}) {
  const [suggestions, setSuggestions] = useState<RouteSuggestion[]>([]);
  const latest = useRef(0);
  const asOf = board?.asOf;
  useEffect(() => {
    const version = ++latest.current;
    if (asOf === undefined) {
      setSuggestions([]);
      return;
    }
    const controller = new AbortController();
    getRouteSuggestions(controller.signal)
      .then((response) => {
        if (version !== latest.current) return;
        setSuggestions(response.status === 'OK' ? response.suggestions : []);
      })
      .catch(() => {
        if (version === latest.current) setSuggestions([]);
      });
    return () => {
      controller.abort();
    };
  }, [asOf]);
  if (!board) return null;
  // One-order suggestions add nothing to the board's own list, except a late order to send now.
  const shown = suggestions.filter((s) => s.kind === 'RUN' || s.kind === 'LATE');
  if (!shown.length) return null;
  return (
    <section className="pos-dispatch-suggestions" aria-label="Suggested runs">
      {shown.map((s) => {
        const names = s.stops.map(stopLabel).join(' → ');
        // Only orders still ready on this board, at the same revision, can be selected.
        const current = s.stops.every((stop) =>
          board.readyOrders.some((o) => o.id === stop.orderId && o.revision === stop.revision),
        );
        return (
          <div className="pos-dispatch-actions" key={s.stops.map((stop) => stop.orderId).join()}>
            <span>
              Suggested: {names} ({s.reason})
            </span>
            <Button
              variant="secondary"
              disabled={disabled || !current}
              aria-label={`Use ${names}`}
              onClick={() => {
                onUse(
                  s.stops.map((stop) => ({
                    orderId: stop.orderId,
                    expectedRevision: stop.revision,
                  })),
                );
              }}
            >
              Use
            </Button>
          </div>
        );
      })}
    </section>
  );
}
