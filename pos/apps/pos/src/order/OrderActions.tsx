import { Button } from '@cassidys/ui';
import type { LocalOrder } from '../outbox/types';
import { OnHoldButton } from './OnHold';

export interface OrderActionsProps {
  busy: boolean;
  /** The order was sent already: Done, Cancel order and card payment instead of Send. */
  sent: boolean;
  /** Nothing to send yet, or the hub could not price it. */
  canSend: boolean;
  /**
   * Finish & pay (wave 17): asks what the order still needs, then shows the order and how
   * it is paid. Nothing is sent until that sheet's Done.
   */
  onSend: () => void;
  onPayCard?: (() => void) | undefined;
  /**
   * The shop's own card terminal takes the cards (ADR-0014): the pay buttons open the Cash /
   * Credit sheet and say "Pay", not "Pay by card".
   */
  recordsPayments?: boolean | undefined;
  /** See what was recorded as paid and undo it (M6-T06b); absent unless the order is paid. */
  onPaymentRecord?: (() => void) | undefined;
  /** Give card money back (M6-T09); absent unless the order was paid and cards are on. */
  onRefundCard?: (() => void) | undefined;
  /** Opens the Discounts sheet (owner, 2026-11-14); absent where the screen has none. */
  onDiscounts?: (() => void) | undefined;
  /** Opens the Lunch specials sheet (owner, 2026-11-14); absent where the menu has none. */
  onLunchSpecials?: (() => void) | undefined;
  /**
   * Note 11 (owner, 2026-11-25): "On hold" beside Finish & pay, opening the list of pickup and
   * dine-in orders sent and not paid in full. Absent where the screen cannot open another order.
   */
  heldOrders?: { onOpen: (order: LocalOrder) => void; canComplete: boolean } | undefined;
  onDone: () => void;
  onDiscard: () => void;
  onCancelOrder: () => void;
  /** Esc belongs to the item being built (its Cancel item), not to Discard order. */
  escTaken?: boolean | undefined;
  className?: string | undefined;
}

/**
 * The order's own actions: Discard or Cancel order, Discounts, Finish & pay or Done, and payment.
 * Under the ticket on narrow layouts; in the action corner beside the work area on the
 * SP-1 order screen (owner photos, 2026-11-09). One Finish & pay replaced Send to kitchen
 * and Send & pay (the owner, 2026-11-13).
 */
export function OrderActions({
  busy,
  sent,
  canSend,
  onSend,
  onPayCard,
  recordsPayments = false,
  onPaymentRecord,
  onRefundCard,
  onDiscounts,
  onLunchSpecials,
  heldOrders,
  onDone,
  onDiscard,
  onCancelOrder,
  escTaken = false,
  className = 'pos-ticket-actions',
}: OrderActionsProps) {
  const esc = escTaken ? undefined : 'Esc';
  // "There should be a button for coupons/% discounts ... then there should be a button for
  // lunch specials" (owner, 2026-11-14): side by side.
  const discounts = (
    <>
      {onDiscounts && (
        <Button
          size="lg"
          variant="secondary"
          className="pos-ticket-wide pos-corner-discounts"
          disabled={busy}
          onClick={onDiscounts}
        >
          Discounts
        </Button>
      )}
      {onLunchSpecials && (
        <Button
          size="lg"
          variant="secondary"
          className="pos-ticket-wide pos-corner-lunch"
          disabled={busy}
          onClick={onLunchSpecials}
        >
          Lunch specials
        </Button>
      )}
    </>
  );
  return (
    <div className={className} role="group" aria-label="Order actions">
      {sent ? (
        <>
          <Button variant="danger" disabled={busy} onClick={onCancelOrder}>
            Cancel order
          </Button>
          {discounts}
          {onPayCard && (
            <Button
              size="lg"
              variant="secondary"
              className="pos-ticket-wide pos-corner-pay"
              disabled={busy}
              onClick={onPayCard}
            >
              {recordsPayments ? 'Pay' : 'Pay by card'}
            </Button>
          )}
          {onPaymentRecord && (
            <Button
              size="lg"
              variant="secondary"
              className="pos-ticket-wide"
              disabled={busy}
              onClick={onPaymentRecord}
            >
              Payment
            </Button>
          )}
          {onRefundCard && (
            <Button
              size="lg"
              variant="secondary"
              className="pos-ticket-wide"
              disabled={busy}
              onClick={onRefundCard}
            >
              Refund card
            </Button>
          )}
          <Button
            size="lg"
            shortcut={esc}
            loading={busy}
            onClick={onDone}
            className="pos-corner-main"
          >
            Done
          </Button>
        </>
      ) : (
        <>
          {/* Says what it throws away (owner, 2026-11-14): the whole order, not the item. */}
          <Button variant="danger" shortcut={esc} disabled={busy} onClick={onDiscard}>
            Discard order
          </Button>
          {discounts}
          {heldOrders && (
            <OnHoldButton
              className="pos-ticket-wide"
              disabled={busy}
              onOpen={heldOrders.onOpen}
              canComplete={heldOrders.canComplete}
            />
          )}
          <Button
            size="lg"
            variant="primary"
            shortcut="Ctrl+S"
            loading={busy}
            disabled={!canSend}
            onClick={onSend}
            className="pos-corner-main"
          >
            Finish &amp; pay
          </Button>
        </>
      )}
    </div>
  );
}
