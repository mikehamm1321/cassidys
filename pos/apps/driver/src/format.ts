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
 * Only an unpaid order says "Collect" with the total. For a part-paid (or refunded or
 * disputed) order the screen does not know the balance, so it shows no amount at all: a
 * total next to "part paid" invites collecting the whole total.
 */
export function amount(order: DispatchOrder) {
  switch (order.paymentStatus) {
    case 'PAID':
      return 'Paid';
    case 'UNPAID':
      return `Collect ${money(order.totalCents)}`;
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
/*
 * The same two rules as formatPhoneForDisplay and phoneDialString in @cassidys/domain
 * (customers/phone-display.ts). The driver app does not depend on that package, so they are
 * repeated here; keep them in step.
 */
/** A stored +1 number as (831) 555-0100; anything else exactly as stored. */
export function phoneForDisplay(stored: string) {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(stored.trim());
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : stored;
}
/** The value for a `tel:` link: digits and a leading plus only. */
export const dialString = (stored: string) => stored.replace(/[^\d+]/g, '');
