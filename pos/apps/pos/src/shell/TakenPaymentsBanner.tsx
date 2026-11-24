import { useId, useMemo, useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import type { TakenPayment } from '../outbox/types';
import {
  TAKEN_ADVICE,
  canOpen,
  takenLine,
  takenState,
  type HubView,
} from '../payments/takenPayments';

export interface TakenPaymentsBannerProps {
  /** Payments taken on this terminal that the hub has no record of. */
  taken: readonly TakenPayment[];
  /** Orders with changes still waiting on this terminal. */
  waitingOrderIds: ReadonlySet<string>;
  /** Orders the hub refused for good, or does not know. */
  refusedOrderIds: ReadonlySet<string>;
  /** The hub's latest word on each noted order it knows. */
  hubViews: ReadonlyMap<string, HubView>;
  /** Open the order (offered once the hub has it). */
  onOpen: (orderId: string) => void;
  /** A person removes the reminder (asked first; there is no undo). */
  onRemove: (orderId: string) => void;
}

/**
 * R-76: under the header on every screen while a payment taken while the hub was away is
 * still noted on this terminal. It stays, across a reload, until a person removes it; each
 * line says what was taken, where the order stands now and what to do. Words, not colour,
 * carry it: every line starts "Payment taken, not recorded yet".
 */
export function TakenPaymentsBanner({
  taken,
  waitingOrderIds,
  refusedOrderIds,
  hubViews,
  onOpen,
  onRemove,
}: TakenPaymentsBannerProps) {
  const [asking, setAsking] = useState<TakenPayment | null>(null);
  // The shared Button takes no ref: the sheet is handed one that finds "Keep" by its id.
  const keepId = useId();
  const keepFocus = useMemo(
    () => ({
      get current(): HTMLElement | null {
        return document.getElementById(keepId);
      },
    }),
    [keepId],
  );
  if (taken.length === 0 && asking === null) return null;
  const keep = () => {
    setAsking(null);
  };
  return (
    <>
      {taken.length > 0 && (
        <section className="pos-queue pos-taken" aria-label="Payments taken, not recorded">
          {taken.map((t) => {
            const hub = hubViews.get(t.orderId);
            const state = takenState({
              waiting: waitingOrderIds.has(t.orderId),
              refused: refusedOrderIds.has(t.orderId),
              hub,
            });
            return (
              <div key={t.orderId} className="pos-banner pos-banner-warning pos-taken-line">
                <p role="status">
                  <strong>Payment taken, not recorded yet.</strong> {takenLine(t, hub)}.{' '}
                  {TAKEN_ADVICE[state]}
                </p>
                <div className="pos-taken-actions">
                  {canOpen(state) && (
                    <Button
                      variant={state === 'owes' ? 'primary' : 'secondary'}
                      onClick={() => {
                        onOpen(t.orderId);
                      }}
                    >
                      Open the order
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setAsking(t);
                    }}
                  >
                    Remove this reminder
                  </Button>
                </div>
              </div>
            );
          })}
        </section>
      )}
      <Sheet
        open={asking !== null}
        title="Remove this payment reminder?"
        onClose={keep}
        initialFocusRef={keepFocus}
        actions={
          <>
            <Button id={keepId} variant="secondary" onClick={keep}>
              Keep the reminder
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const orderId = asking?.orderId;
                setAsking(null);
                if (orderId !== undefined) onRemove(orderId);
              }}
            >
              Remove the reminder
            </Button>
          </>
        }
      >
        {asking !== null && (
          <div className="pos-remove-confirm">
            <p>{takenLine(asking, hubViews.get(asking.orderId))}.</p>
            <p>
              Remove it only when the payment is recorded on the order, or the customer did not pay,
              or the money was given back. If the shop has money that is not recorded, keep the
              reminder. This cannot be undone. Who removed it, and when, goes in the hub&apos;s
              activity log.
            </p>
          </div>
        )}
      </Sheet>
    </>
  );
}
