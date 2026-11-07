import type { OrderSnapshot, PricedLine } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { money } from './menuView';

export interface TicketProps {
  order: OrderSnapshot;
  busy: boolean;
  onLine: (line: PricedLine) => void;
  onToggleComplimentary: (ruleId: string, declined: boolean) => void;
  onSend: () => void;
  onDiscard: () => void;
}

const TYPE_LABEL: Readonly<Record<OrderSnapshot['fulfillment']['type'], string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/** The always-visible right panel: lines, discounts, totals, free items, Send and Discard. */
export function Ticket({
  order,
  busy,
  onLine,
  onToggleComplimentary,
  onSend,
  onDiscard,
}: TicketProps) {
  const { quote, fulfillment } = order;
  const lines = quote.lines;
  return (
    <aside className="pos-ticket" aria-label="Ticket">
      <header className="pos-ticket-head">
        <strong>{TYPE_LABEL[fulfillment.type]}</strong>
        {fulfillment.tableNumber !== undefined && <span> · table {fulfillment.tableNumber}</span>}
        {fulfillment.scheduledAt !== undefined && <span> · scheduled</span>}
      </header>
      <ol className="pos-ticket-lines">
        {lines.length === 0 && <li className="pos-muted">Nothing on the ticket yet.</li>}
        {lines.map((line) => (
          <li key={line.lineId}>
            <button
              type="button"
              className="pos-ticket-line ui-target"
              onClick={() => {
                onLine(line);
              }}
            >
              <span className="pos-ticket-qty">{line.quantity} ×</span>
              <span className="pos-ticket-name">
                {line.variantName} {line.itemName}
                {line.kitchen.modifiers.length > 0 && (
                  <small>
                    {line.kitchen.modifiers
                      .map(
                        (m) =>
                          `${m.action === 'REMOVE' ? 'no ' : m.action === 'EXTRA' ? 'extra ' : ''}${m.label}${m.portion === 'WHOLE' ? '' : ` (${m.portion.toLowerCase()})`}`,
                      )
                      .join(', ')}
                  </small>
                )}
              </span>
              <span className="pos-ticket-cents">{money(line.extendedCents)}</span>
            </button>
          </li>
        ))}
      </ol>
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
      <div className="pos-ticket-actions">
        <Button variant="danger" shortcut="Esc" disabled={busy} onClick={onDiscard}>
          Discard
        </Button>
        <Button
          size="lg"
          shortcut="Ctrl+S"
          loading={busy}
          disabled={lines.length === 0}
          onClick={onSend}
        >
          Send to kitchen
        </Button>
      </div>
    </aside>
  );
}
