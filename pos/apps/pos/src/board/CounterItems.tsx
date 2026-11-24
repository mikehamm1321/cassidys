import type { CounterItem, OrderSummary } from '@cassidys/contracts';
import './counter.css';

/**
 * Q-78 (owner 2026-11-22): salads, sides and drinks are not made in the kitchen; the cashier
 * bags them when the customer or driver comes. The hub decides which they are
 * (`OrderSummary.counterItems`, from its own routing); the board only shows its answer.
 *
 * Free items are not shown here (owner 2026-11-24: on the driver's receipt only). The hub no
 * longer lists them; an entry still marked `free` (a hub not yet updated) is left out, so it
 * can never read as something that was bought.
 */
export const COUNTER_TITLE = 'Add at the counter';

/** "2× Salad (Ranch)", "1× 2 Liter Soda (Coke)". */
export function counterItemText(item: CounterItem): string {
  const details = item.details?.length ? ` (${item.details.join(', ')})` : '';
  return `${String(item.quantity)}× ${item.name}${details}`;
}

/** The list for an order the counter still hands over; none once it is finished. */
export function counterItemsOf(order: OrderSummary): readonly CounterItem[] {
  const open = ['ACCEPTED', 'IN_PRODUCTION', 'READY'].includes(order.fulfillmentStatus);
  return open ? (order.counterItems ?? []).filter((item) => item.free !== true) : [];
}

/** The row's line under the order: visible without opening it. */
export function CounterRowLine({ order }: { order: OrderSummary }) {
  const items = counterItemsOf(order);
  if (items.length === 0) return null;
  return (
    <span className="pos-board-counter">
      <strong>{COUNTER_TITLE}:</strong> {items.map(counterItemText).join(', ')}
    </span>
  );
}

/** The same list in the order's sheet, one item a line. */
export function CounterSheetList({ order }: { order: OrderSummary }) {
  const items = counterItemsOf(order);
  if (items.length === 0) return null;
  return (
    <section className="pos-board-counter-sheet" aria-label={COUNTER_TITLE}>
      <h3>{COUNTER_TITLE}</h3>
      <ul>
        {items.map((item, i) => (
          <li key={`${item.name}-${String(i)}`}>{counterItemText(item)}</li>
        ))}
      </ul>
    </section>
  );
}

/** For the row's spoken name. */
export function counterSpoken(order: OrderSummary): string {
  const items = counterItemsOf(order);
  return items.length === 0
    ? ''
    : `, ${COUNTER_TITLE.toLowerCase()}: ${items.map(counterItemText).join(', ')}`;
}
