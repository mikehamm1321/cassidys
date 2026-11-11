import { Button } from '@cassidys/ui';

export interface OrderActionsProps {
  busy: boolean;
  /** The order was sent already: Done, Cancel order and card payment instead of Send. */
  sent: boolean;
  /** Nothing to send yet, or the hub could not price it. */
  canSend: boolean;
  sendingWithCard?: boolean | undefined;
  onSend: () => void;
  onSendAndPay?: (() => void) | undefined;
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
  onDone: () => void;
  onDiscard: () => void;
  onCancelOrder: () => void;
  /** Esc belongs to the item being built (its Cancel), not to Discard. */
  escTaken?: boolean | undefined;
  className?: string | undefined;
}

/**
 * The order's own actions: Discard or Cancel order, Send to kitchen or Done, and card
 * payment. Under the ticket on narrow layouts; in the action corner beside the work area
 * on the SP-1 order screen (owner photos, 2026-11-09).
 */
export function OrderActions({
  busy,
  sent,
  canSend,
  sendingWithCard = false,
  onSend,
  onSendAndPay,
  onPayCard,
  recordsPayments = false,
  onPaymentRecord,
  onRefundCard,
  onDone,
  onDiscard,
  onCancelOrder,
  escTaken = false,
  className = 'pos-ticket-actions',
}: OrderActionsProps) {
  const esc = escTaken ? undefined : 'Esc';
  return (
    <div className={className} role="group" aria-label="Order actions">
      {sent ? (
        <>
          <Button variant="danger" disabled={busy} onClick={onCancelOrder}>
            Cancel order
          </Button>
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
          <Button variant="danger" shortcut={esc} disabled={busy} onClick={onDiscard}>
            Discard
          </Button>
          {onSendAndPay && (
            <Button
              size="lg"
              variant="secondary"
              className="pos-ticket-wide pos-corner-pay"
              loading={sendingWithCard}
              disabled={busy || !canSend}
              onClick={onSendAndPay}
            >
              {recordsPayments ? 'Send & pay' : 'Send & pay by card'}
            </Button>
          )}
          <Button
            size="lg"
            variant="primary"
            shortcut="Ctrl+S"
            loading={busy && !sendingWithCard}
            disabled={(busy && sendingWithCard) || !canSend}
            onClick={onSend}
            className="pos-corner-main"
          >
            Send to kitchen
          </Button>
        </>
      )}
    </div>
  );
}
