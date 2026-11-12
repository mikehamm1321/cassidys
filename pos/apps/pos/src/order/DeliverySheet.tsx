import { Button, Sheet } from '@cassidys/ui';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import { money } from './menuView';

export interface DeliverySheetProps {
  order: LocalOrder;
  busy: boolean;
  onClose: () => void;
  onCustomer: () => void;
  onRecheck: () => void;
  onPickup: () => void;
  /**
   * The Finish order step (Q-67): go on to the send the cashier pressed. Offered once the hub
   * has the customer's address and could price the delivery.
   */
  onContinue?: (() => void) | undefined;
  continueLabel?: string | undefined;
}

/** Displays only the hub's saved evidence and amounts. Mutations use the parent order client. */
export function DeliverySheet({
  order,
  busy,
  onClose,
  onCustomer,
  onRecheck,
  onPickup,
  onContinue,
  continueLabel = 'Continue',
}: DeliverySheetProps) {
  const confirmed = isConfirmed(order);
  const snapshot = confirmed ? order.snapshot : undefined;
  const address = snapshot?.customer?.address;
  const delivery = snapshot?.delivery;
  const eligibility = delivery?.eligibility;
  const quote = snapshot?.quote;
  const deliveryFee = quote?.ok ? quote.fees.find((fee) => fee.kind === 'DELIVERY') : undefined;
  const draft = !order.snapshot || order.snapshot.fulfillmentStatus === 'DRAFT';
  const location = delivery?.location;
  return (
    <Sheet
      open
      title="Delivery details"
      side="right"
      size="lg"
      onClose={onClose}
      actions={
        draft ? (
          <>
            <Button variant="secondary" disabled={busy || !confirmed} onClick={onRecheck}>
              Check address again
            </Button>
            <Button variant="secondary" disabled={busy} onClick={onPickup}>
              Change to pickup
            </Button>
            {onContinue && (
              <Button
                variant="primary"
                disabled={busy || address === undefined || quote?.ok !== true}
                onClick={onContinue}
              >
                {continueLabel}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <div className="pos-delivery-details">
        {!confirmed ? (
          <p role="status">
            Waiting for the hub to confirm changes. Delivery eligibility and totals will update when
            it answers.
          </p>
        ) : (
          <>
            <h3>Selected address</h3>
            {address ? (
              <div>
                <p>
                  <strong>
                    {snapshot.customer?.name} · {address.label}
                  </strong>
                </p>
                <p>{address.line1}</p>
                {address.line2 && <p>{address.line2}</p>}
                <p>
                  {address.city}, {address.region} {address.postalCode}
                </p>
                {address.instructions && (
                  <p className="pos-customer-notes">{address.instructions}</p>
                )}
              </div>
            ) : (
              <p>Select a customer and saved delivery address.</p>
            )}
            <h3>Delivery check</h3>
            {eligibility?.status === 'MATCH' ? (
              <>
                <p>
                  <strong>{eligibility.zoneName}</strong> · In delivery area
                </p>
                <dl className="pos-facts">
                  <dt>{deliveryFee?.label ?? 'Configured delivery fee'}</dt>
                  <dd>{money(deliveryFee?.cents ?? eligibility.feeCents)}</dd>
                  <dt>Food minimum after discounts</dt>
                  <dd>{money(eligibility.minimumSubtotalCents)}</dd>
                </dl>
              </>
            ) : (
              <p>
                {eligibility?.status === 'OUTSIDE'
                  ? 'Outside the delivery area.'
                  : eligibility?.status === 'AMBIGUOUS'
                    ? 'Delivery areas overlap; a manager needs to correct the configuration.'
                    : 'Delivery is not confirmed.'}
              </p>
            )}
            {quote && !quote.ok && (
              <div role="alert">
                {quote.errors.map((error, index) => (
                  <p key={index}>{error.message}</p>
                ))}
              </div>
            )}
            {quote?.ok && (
              <dl className="pos-facts">
                <dt>Food subtotal</dt>
                <dd>{money(quote.subtotalCents)}</dd>
                <dt>Discounts</dt>
                <dd>{money(quote.discountCents)}</dd>
                <dt>Tax</dt>
                <dd>{money(quote.taxCents)}</dd>
                <dt>Order total</dt>
                <dd>{money(quote.totalCents)}</dd>
              </dl>
            )}
            {location?.status === 'MATCH' && (
              <p>
                {location.source === 'CACHE' ? 'Saved location' : 'Address lookup'} ·{' '}
                {location.precision === 'ROOFTOP'
                  ? 'Exact address'
                  : `${location.precision.toLowerCase()} location`}
                <br />
                Last located: {new Date(location.lookedUpAt).toLocaleString()}
                {location.stale && <strong> · Needs a fresh lookup</strong>}
              </p>
            )}
            {delivery?.notices.map((notice) => (
              <p role="status" key={notice}>
                {notice}
              </p>
            ))}
          </>
        )}
        {draft && (
          <Button disabled={busy} onClick={onCustomer}>
            Select customer / address
          </Button>
        )}
      </div>
    </Sheet>
  );
}
