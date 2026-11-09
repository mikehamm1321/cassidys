import type { OrderSnapshot } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import { money } from './menuView';
import type { TicketLineView } from './ticketView';

export interface TicketProps {
  order: LocalOrder;
  lines: TicketLineView[];
  busy: boolean;
  /** The order was sent already: changes are revisions, Esc is Done, cancelling needs a reason. */
  sent: boolean;
  onLine: (lineId: string) => void;
  onToggleComplimentary: (ruleId: string, declined: boolean) => void;
  onNote: () => void;
  onCustomer?: (() => void) | undefined;
  onHistory?: (() => void) | undefined;
  onDelivery?: (() => void) | undefined;
  onSend: () => void;
  /** Take a card payment on the reader; absent when the order cannot be paid by card now. */
  onPayCard?: (() => void) | undefined;
  onDone: () => void;
  onDiscard: () => void;
  onCancelOrder: () => void;
}

const TYPE_LABEL: Readonly<Record<OrderSnapshot['fulfillment']['type'], string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

const STATUS_WORD: Readonly<Record<string, string>> = {
  ACCEPTED: 'accepted',
  IN_PRODUCTION: 'in the kitchen',
  READY: 'ready',
};

/**
 * The always-visible right panel: lines, discounts, totals, free items, the
 * note, and the actions. Prices come from the hub's snapshot; while a change
 * waits in the terminal outbox the line shows without one and the totals
 * step aside (the terminal never prices, ADR-0004).
 */
export function Ticket({
  order,
  lines,
  busy,
  sent,
  onLine,
  onToggleComplimentary,
  onNote,
  onCustomer,
  onHistory,
  onDelivery,
  onSend,
  onPayCard,
  onDone,
  onDiscard,
  onCancelOrder,
}: TicketProps) {
  const { fulfillment } = order;
  const confirmed = isConfirmed(order);
  const quote = order.snapshot?.quote;
  const status = order.snapshot?.fulfillmentStatus;
  return (
    <aside className="pos-ticket" aria-label="Ticket">
      <header className="pos-ticket-head">
        {fulfillment.type === 'DELIVERY' && onDelivery ? (
          <Button variant="ghost" onClick={onDelivery} aria-label="Delivery details">
            Delivery details
          </Button>
        ) : (
          <strong>{TYPE_LABEL[fulfillment.type]}</strong>
        )}
        {fulfillment.tableNumber !== undefined && <span> · table {fulfillment.tableNumber}</span>}
        {fulfillment.scheduledAt !== undefined && <span> · scheduled</span>}
        {sent && status !== undefined && (
          <span className="pos-ticket-sent"> · {STATUS_WORD[status] ?? status.toLowerCase()}</span>
        )}
        {order.queued > 0 && (
          <span className="pos-ticket-pending" role="status">
            {' '}
            · {order.queued} {order.queued === 1 ? 'change' : 'changes'} waiting for the hub
          </span>
        )}
        <Button variant="ghost" onClick={onNote} aria-label="Order note">
          {fulfillment.note === undefined || fulfillment.note === '' ? 'Note' : 'Edit note'}
        </Button>
      </header>
      {onCustomer && (
        <div className="pos-ticket-customer">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={onCustomer}
            aria-label={
              order.snapshot?.customer
                ? `Customer: ${order.snapshot.customer.name}`
                : 'Add customer'
            }
          >
            {order.snapshot?.customer?.name ?? 'Add customer'}
          </Button>
          {onHistory && (
            <Button
              variant="secondary"
              disabled={busy || order.customerSelectionPending}
              onClick={onHistory}
            >
              Order history
            </Button>
          )}
          {order.customerSelectionPending && (
            <p role="status">Customer change waiting for the hub</p>
          )}
          {order.snapshot?.customer && (
            <>
              {order.customerSelectionPending && <small>Last confirmed details:</small>}
              {order.snapshot.customer.phone && <span>{order.snapshot.customer.phone.number}</span>}
              {order.snapshot.customer.address && (
                <span>
                  {order.snapshot.customer.address.line1} {order.snapshot.customer.address.line2}
                  <small>
                    {order.snapshot.customer.address.city}, {order.snapshot.customer.address.region}{' '}
                    {order.snapshot.customer.address.postalCode}
                  </small>
                  {order.snapshot.customer.address.instructions && (
                    <small>{order.snapshot.customer.address.instructions}</small>
                  )}
                </span>
              )}
              {order.snapshot.customer.flags.length > 0 && (
                <strong className="pos-customer-flags">
                  {order.snapshot.customer.flags
                    .map((f) => (f === 'VIP' ? 'VIP' : 'No delivery'))
                    .join(' · ')}
                </strong>
              )}
            </>
          )}
        </div>
      )}
      {confirmed && order.snapshot?.promise && (
        <p className="pos-ticket-note">
          {order.snapshot.promise.basis === 'SCHEDULED' ? 'Scheduled for:' : 'Estimated by:'}{' '}
          {new Date(order.snapshot.promise.promisedAt).toLocaleString('en-US', {
            timeZone: order.snapshot.promise.timeZone,
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })}
        </p>
      )}
      {fulfillment.note !== undefined && fulfillment.note !== '' && (
        <p className="pos-ticket-note">“{fulfillment.note}”</p>
      )}
      <ol className="pos-ticket-lines">
        {lines.length === 0 && <li className="pos-muted">Nothing on the ticket yet.</li>}
        {lines.map((line) => (
          <li key={line.lineId}>
            <button
              type="button"
              className="pos-ticket-line ui-target"
              onClick={() => {
                onLine(line.lineId);
              }}
            >
              <span className="pos-ticket-qty">{line.quantity} ×</span>
              <span className="pos-ticket-name">
                {line.name}
                {line.modifiers !== '' && <small>{line.modifiers}</small>}
              </span>
              <span className="pos-ticket-cents">
                {line.priced === undefined ? (
                  <span aria-label="price pending">—</span>
                ) : (
                  money(line.priced.extendedCents)
                )}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {confirmed && quote?.ok ? (
        <dl className="pos-ticket-totals">
          {quote.adjustments.map((a) => (
            <div key={a.id} className="pos-ticket-row">
              <dt>{a.label}</dt>
              <dd>{money(a.cents)}</dd>
            </div>
          ))}
          {quote.complimentary.map((c) => (
            <div key={c.ruleId} className="pos-ticket-row">
              <dt>
                {c.declined
                  ? `No ${c.label.toLowerCase()}`
                  : `Free: ${String(c.quantity)} × ${c.label}`}
              </dt>
              <dd>
                <Button
                  variant="ghost"
                  onClick={() => {
                    onToggleComplimentary(c.ruleId, !c.declined);
                  }}
                >
                  {c.declined ? 'Add back' : `No ${c.label.toLowerCase()}`}
                </Button>
              </dd>
            </div>
          ))}
          <div className="pos-ticket-row">
            <dt>Subtotal</dt>
            <dd>{money(quote.subtotalCents - quote.discountCents)}</dd>
          </div>
          {quote.fees.map((f) => (
            <div key={f.label} className="pos-ticket-row">
              <dt>{f.label}</dt>
              <dd>{money(f.cents)}</dd>
            </div>
          ))}
          <div className="pos-ticket-row">
            <dt>Tax</dt>
            <dd>{money(quote.taxCents)}</dd>
          </div>
          <div className="pos-ticket-row pos-ticket-total">
            <dt>Total</dt>
            <dd>{money(quote.totalCents)}</dd>
          </div>
        </dl>
      ) : confirmed && quote && !quote.ok ? (
        <div className="pos-ticket-totals" role="alert">
          <strong>Price not ready</strong>
          {quote.errors.map((error, index) => (
            <p key={index}>{error.message}</p>
          ))}
        </div>
      ) : (
        <p className="pos-ticket-totals pos-muted" role="status">
          Totals come from the hub, which is not answering. The order is saved on this terminal and
          priced when the hub is back.
        </p>
      )}
      <div className="pos-ticket-actions">
        {sent ? (
          <>
            <Button variant="danger" disabled={busy} onClick={onCancelOrder}>
              Cancel order
            </Button>
            {onPayCard && (
              <Button size="lg" variant="secondary" disabled={busy} onClick={onPayCard}>
                Pay by card
              </Button>
            )}
            <Button size="lg" shortcut="Esc" loading={busy} onClick={onDone}>
              Done
            </Button>
          </>
        ) : (
          <>
            <Button variant="danger" shortcut="Esc" disabled={busy} onClick={onDiscard}>
              Discard
            </Button>
            <Button
              size="lg"
              shortcut="Ctrl+S"
              loading={busy}
              disabled={lines.length === 0 || (quote !== undefined && !quote.ok)}
              onClick={onSend}
            >
              Send to kitchen
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}
