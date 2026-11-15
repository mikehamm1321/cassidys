import type { DispatchOrder } from '@cassidys/contracts';

/** Shared by the run on the road and the run waiting at the shop, so both read the same. */
export const number = (order: DispatchOrder) =>
  order.displayNumber === null ? `Order ${order.id.slice(-6)}` : `#${order.displayNumber}`;
export const money = (cents: number) =>
  `$${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
export function destination(order: DispatchOrder) {
  const address = order.customer?.address;
  return address
    ? [
        address.line1,
        address.line2,
        address.city,
        address.region,
        address.postalCode,
        address.country,
      ]
        .filter(Boolean)
        .join(', ')
    : '';
}
export function navigation(order: DispatchOrder) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('destination', destination(order));
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}
/**
 * What the driver does about money at the door, from the hub's own total and payment state.
 * Only an unpaid order says "Collect" with the total: for a part-paid order the screen does
 * not know the balance, so it sends the driver to the counter rather than guess.
 */
export function amount(order: DispatchOrder) {
  switch (order.paymentStatus) {
    case 'PAID':
      return 'Paid';
    case 'UNPAID':
      return `Collect ${money(order.totalCents)}`;
    case 'COMPED':
      return 'No charge';
    default:
      return `${money(order.totalCents)} · ${order.paymentStatus.toLowerCase().replaceAll('_', ' ')}: check what to collect at the counter`;
  }
}
