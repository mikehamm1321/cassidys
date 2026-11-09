import type { StatusState } from '@cassidys/ui';
import { Button } from '@cassidys/ui';
import type { OutboxEntry } from '../outbox/types';

export interface QueueBannerProps {
  hub: StatusState;
  /** Queued hub calls on this terminal (all orders). */
  count: number;
  /** Entries the hub refused for good, one per stuck order (the first refused entry). */
  stuck: OutboxEntry[];
  onRemoveOrder: (orderId: string) => void;
}

function startedAt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/**
 * Under the header on every screen while something waits for the hub
 * (BLUEPRINT §5.2 "Hub down": red banner, queued count). A stuck order (the
 * hub answered no, for good) is listed with what it said and a way to drop
 * it from this terminal; nothing is dropped on its own.
 */
export function QueueBanner({ hub, count, stuck, onRemoveOrder }: QueueBannerProps) {
  if (hub !== 'down' && count === 0) return null;
  const waiting = count - stuck.length;
  return (
    <div className="pos-queue" role={hub === 'down' ? 'alert' : 'status'}>
      {hub === 'down' && (
        <p className="pos-banner pos-banner-error">
          Store server unreachable. Orders are saved on this terminal and sent when it is back.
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
          ) : (
            <>
              An order started at {startedAt(entry.createdAt)} could not be sent:{' '}
              {entry.lastError?.message}{' '}
            </>
          )}
          <Button
            variant="secondary"
            onClick={() => {
              onRemoveOrder(entry.orderId);
            }}
          >
            Remove from this terminal
          </Button>
        </p>
      ))}
    </div>
  );
}
