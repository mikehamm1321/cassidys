import { useId, useMemo, useState } from 'react';
import type { StatusState } from '@cassidys/ui';
import { Button, Sheet } from '@cassidys/ui';
import type { OutboxEntry } from '../outbox/types';

/** What removing one order's waiting changes would lose, in the cashier's words. */
export interface LostOrder {
  /** ISO time the order was taken (started on this terminal). */
  takenAt: string;
  /** Its items as the ticket names them, when the order is on screen here. */
  items?: readonly string[] | undefined;
  /** Its changes still waiting on this terminal. */
  changes: number;
}

export interface QueueBannerProps {
  hub: StatusState;
  /** Queued hub calls on this terminal (all orders). */
  count: number;
  /** Entries the hub refused for good, one per stuck order (the first refused entry). */
  stuck: OutboxEntry[];
  /** Every refused entry, across all stuck orders (default: one per stuck order). */
  refusedCount?: number | undefined;
  /** Called once the cashier has confirmed the removal. */
  onRemoveOrder: (orderId: string) => void;
  /** What a removal would lose (default: the time of the refused change only). */
  describeOrder?: ((orderId: string) => LostOrder | undefined) | undefined;
}

function startedAt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/** "An order taken at 6:42 PM with 3 items: Bread Sticks, Large Pepperoni and 1 more." */
export function lostOrderText(lost: LostOrder): string {
  const time = startedAt(lost.takenAt);
  const taken = time === '' ? 'An order' : `An order taken at ${time}`;
  const items = lost.items ?? [];
  if (items.length > 0) {
    const shown = items.slice(0, 2).join(', ');
    const more = items.length > 2 ? ` and ${String(items.length - 2)} more` : '';
    return `${taken} with ${plural(items.length, 'item', 'items')}: ${shown}${more}.`;
  }
  return lost.changes > 0
    ? `${taken}, with ${plural(lost.changes, 'change', 'changes')} the hub has not taken.`
    : `${taken}.`;
}

/**
 * Under the header on every screen while something waits for the hub
 * (BLUEPRINT §5.2 "Hub down": red banner, queued count). A stuck order (the
 * hub answered no, for good) is listed with what it said and a way to drop
 * it from this terminal; nothing is dropped on its own, and dropping asks first,
 * naming what will be lost (job 4, w84): there is no undo.
 */
export function QueueBanner({
  hub,
  count,
  stuck,
  refusedCount = stuck.length,
  onRemoveOrder,
  describeOrder,
}: QueueBannerProps) {
  const [confirming, setConfirming] = useState<{ orderId: string; lost: LostOrder } | null>(null);
  // The shared Button takes no ref: the sheet is handed one that finds "Keep it" by its id.
  const keepId = useId();
  const keepFocus = useMemo(
    () => ({
      get current(): HTMLElement | null {
        return document.getElementById(keepId);
      },
    }),
    [keepId],
  );
  if (hub !== 'down' && count === 0 && confirming === null) return null;
  // An order can hold more than one refused change; none of them is on its way.
  const waiting = count - refusedCount;
  const ask = (entry: OutboxEntry) => {
    setConfirming({
      orderId: entry.orderId,
      lost: describeOrder?.(entry.orderId) ?? { takenAt: entry.createdAt, changes: 0 },
    });
  };
  const keep = () => {
    setConfirming(null);
  };
  return (
    <div className="pos-queue" role={hub === 'down' ? 'alert' : 'status'}>
      {hub === 'down' && (
        <p className="pos-banner pos-banner-error">
          The hub is not answering. Orders are saved on this terminal and sent when it is back.
        </p>
      )}
      {waiting > 0 && (
        <p className="pos-banner pos-banner-warning">
          {waiting} {waiting === 1 ? 'change' : 'changes'} on this terminal not yet sent to the
          kitchen.
        </p>
      )}
      {stuck.map((entry) => (
        <p key={entry.orderId} className="pos-banner pos-banner-error">
          {entry.lastError?.code === 'ORDER_PAYMENT_ADJUSTMENT_REQUIRED' ? (
            <>
              A change to an order started at {startedAt(entry.createdAt)} was refused because a
              payment holds its price. Finish or cancel an open card payment on that order, or ask a
              manager. Then remove this order&apos;s waiting changes and make them again.{' '}
            </>
          ) : (entry.lastError?.status ?? 0) >= 500 ? (
            // Backlog 6: the hub failed on it three times; the orders after it went on.
            <>
              An order started at {startedAt(entry.createdAt)} could not be sent: the hub failed on
              it three times. It is kept on this terminal, and the orders after it are being sent.
              Tell a manager.{' '}
            </>
          ) : (
            <>
              An order started at {startedAt(entry.createdAt)} could not be sent:{' '}
              {entry.lastError?.message}{' '}
            </>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              ask(entry);
            }}
          >
            Remove from this terminal
          </Button>
        </p>
      ))}
      <Sheet
        open={confirming !== null}
        title="Remove this order from this terminal?"
        onClose={keep}
        initialFocusRef={keepFocus}
        actions={
          <>
            <Button id={keepId} variant="secondary" onClick={keep}>
              Keep it
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const orderId = confirming?.orderId;
                setConfirming(null);
                if (orderId !== undefined) onRemoveOrder(orderId);
              }}
            >
              Remove it
            </Button>
          </>
        }
      >
        {confirming !== null && (
          <div className="pos-remove-confirm">
            <p>{lostOrderText(confirming.lost)}</p>
            <p>
              What the hub has not taken is lost for good. Nothing on this terminal can bring it
              back.
            </p>
          </div>
        )}
      </Sheet>
    </div>
  );
}
