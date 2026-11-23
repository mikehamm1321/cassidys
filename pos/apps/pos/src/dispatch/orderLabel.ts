import type { DispatchOrder } from '@cassidys/contracts';
import { deliveryOrderLabel } from '@cassidys/domain';
import { shopTimeZone } from '../shell/shopTime';

/**
 * R-90: what the dispatch board calls a delivery, the same way the order screens do
 * (board/orderName.ts): "#13", or before it has a number "Sat 6:00 PM · Dana". Never a piece
 * of the order's id.
 */
export function dispatchOrderLabel(order: DispatchOrder, zone?: string): string {
  return deliveryOrderLabel(order, { timeZone: shopTimeZone(zone) });
}

/** The label with the customer beside it ("#13 · Dana"); an order without a number already names them. */
export function dispatchOrderWithCustomer(order: DispatchOrder, zone?: string): string {
  const label = dispatchOrderLabel(order, zone);
  return order.displayNumber === null ? label : `${label} · ${order.customer?.name ?? 'Customer'}`;
}
