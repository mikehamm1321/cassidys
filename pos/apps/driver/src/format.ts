import type { DispatchOrder } from '@cassidys/contracts';
import { cents, deliveryOrderLabel, formatCents, promisedTime } from '@cassidys/domain';

/**
 * Shared by the run on the road and the run waiting at the shop, so both read the same.
 * R-90: the number as the shop says it; before it has one, when it is promised and who it is
 * for (the phone is in the shop's time zone). Never part of the order's id.
 */
export const number = (order: DispatchOrder) => deliveryOrderLabel(order, {});
/** "Promised 6:08 PM" (with its day when it is not today); nothing without a promised time. */
export const promised = (order: DispatchOrder, now: Date = new Date()): string | undefined => {
  if (!order.promisedAt) return undefined;
  const time = promisedTime(order.promisedAt, now, {});
  return time === '' ? undefined : `Promised ${time}`;
};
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
 * Only an unpaid order says "Collect" with the total. For a part-paid (or refunded or
 * disputed) order the screen does not know the balance, so it shows no amount at all: a
 * total next to "part paid" invites collecting the whole total.
 */
export function amount(order: DispatchOrder) {
  switch (order.paymentStatus) {
    case 'PAID':
      return 'Paid';
    case 'UNPAID':
      return `Collect ${formatCents(cents(order.totalCents))}`;
    case 'COMPED':
      return 'No charge';
    case 'PARTIALLY_PAID':
      return 'Part paid: check with the shop what to collect';
    case 'PARTIALLY_REFUNDED':
      return 'Part refunded: check with the shop what to collect';
    case 'REFUNDED':
      return 'Refunded: check with the shop what to collect';
    case 'DISPUTED':
      return 'Payment disputed: check with the shop what to collect';
  }
}
