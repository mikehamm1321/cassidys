import { formatCents } from './format';
import type { QuoteState } from './useQuote';

export interface PricePanelProps {
  quote: QuoteState;
  quantity: number;
}

/**
 * The live price as the hub quoted it: unit price, line total, and the
 * component list (zero-cent lines muted). Errors replace the price.
 */
export function PricePanel({ quote, quantity }: PricePanelProps) {
  const line = quote.ok?.lines[0];
  const failed = quote.errors.length > 0;
  return (
    <section
      className={`pb-price${quote.pending ? ' pb-price-pending' : ''}`}
      aria-label="Price"
      aria-busy={quote.pending || undefined}
    >
      {failed ? (
        <ul className="pb-errors" role="alert">
          {quote.errors.map((message, i) => (
            <li key={`${i}:${message}`}>{message}</li>
          ))}
        </ul>
      ) : line === undefined ? (
        <p className="pb-extended">
          {quote.pending
            ? 'Pricing…'
            : quote.hubAway
              ? 'Hub not answering: priced when it is back'
              : 'No price yet'}
        </p>
      ) : (
        <>
          <output className="pb-unit" aria-label="Unit price">
            {formatCents(line.unitCents)}
          </output>
          <p className="pb-extended">
            {quantity} × {formatCents(line.unitCents)} ={' '}
            <output aria-label="Line total">{formatCents(line.extendedCents)}</output>
            {quote.pending && <span> · updating</span>}
          </p>
          <ul className="pb-components" aria-label="Price breakdown">
            {line.components.map((component, i) => (
              <li
                key={`${i}:${component.label}`}
                className={component.cents === 0 ? 'pb-component-free' : undefined}
              >
                <span>{component.label}</span>
                <span>{formatCents(component.cents)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
