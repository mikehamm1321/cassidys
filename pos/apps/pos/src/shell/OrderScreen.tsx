import { useEffect, useState } from 'react';
import { Button, useToast } from '@cassidys/ui';
import { cancelOrder, describeError, type DraftOrder, type FulfillmentType } from '../api';

const TYPE_LABEL: Readonly<Record<FulfillmentType, string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

export interface OrderScreenProps {
  order: DraftOrder;
  employeeName: string;
  onDiscarded: () => void;
}

/**
 * Placeholder for the three-panel order screen (M3-T07). It proves the draft
 * exists on the hub and lets staff back out: Discard cancels the draft with
 * the reason "discarded", which needs no special permission.
 */
export function OrderScreen({ order, employeeName, onDiscarded }: OrderScreenProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const discard = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await cancelOrder(order.id, order.revision, 'discarded');
      onDiscarded();
    } catch (error) {
      toast.show({
        kind: 'error',
        title: 'Could not discard the order',
        message: describeError(error),
      });
      setBusy(false);
    }
  };

  // Esc backs out of the draft, the only "back" that makes sense here (BLUEPRINT §13.4).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void discard();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  });

  const { fulfillment } = order;
  return (
    <section className="pos-screen pos-order" aria-labelledby="pos-order-title">
      <h1 id="pos-order-title" className="pos-title">
        Order #— · draft
      </h1>
      <dl className="pos-facts">
        <dt>Order id</dt>
        <dd className="pos-mono">{order.id}</dd>
        <dt>Type</dt>
        <dd>
          {TYPE_LABEL[fulfillment.type]}
          {fulfillment.tableNumber !== undefined && ` · table ${fulfillment.tableNumber}`}
          {fulfillment.scheduledAt !== undefined && ` · ${fulfillment.scheduledAt}`}
        </dd>
        <dt>Taken by</dt>
        <dd>{employeeName}</dd>
        <dt>Revision</dt>
        <dd>{order.revision}</dd>
      </dl>
      <p className="pos-muted">
        The order-entry screen (categories, builder, live ticket) arrives in M3-T07. Until then this
        draft holds no lines.
      </p>
      <div className="pos-actions">
        <Button
          variant="danger"
          size="lg"
          shortcut="Esc"
          loading={busy}
          onClick={() => {
            void discard();
          }}
        >
          Discard
        </Button>
      </div>
    </section>
  );
}
