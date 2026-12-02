import type { Channel, OrderCustomer } from '@cassidys/contracts';
import type { FulfillmentType } from './lifecycle';

/** Why the hub will not send the order yet (Q-67). */
export type CustomerRequirementRefusal =
  'ORDER_CUSTOMER_REQUIRED' | 'ORDER_CUSTOMER_PHONE_REQUIRED';

/** The shop's switch (`orderRules.requireCustomer`); on unless the shop turns it off. */
export interface OrderRules {
  requireCustomer: boolean;
}
export const DEFAULT_ORDER_RULES: Readonly<OrderRules> = { requireCustomer: true };

/**
 * Orders a person types in at the shop. The website, the phone assistant and a marketplace
 * bring the caller's own name and phone with the order, so they are not asked again.
 */
const STAFF_CHANNELS: ReadonlySet<Channel> = new Set<Channel>(['COUNTER', 'PHONE']);
/** Delivery has its own, stricter checks (a customer and an address) in the delivery quote. */
const NEEDS_PHONE: ReadonlySet<FulfillmentType> = new Set<FulfillmentType>(['PICKUP', 'DINE_IN']);

/**
 * Q-67: the owner wants a staff-entered pickup or dine-in order to carry a customer the shop
 * can call. `fileHasPhone` covers a customer whose file has a phone although none was picked
 * for this order (several numbers, none marked primary).
 */
export function customerRequirement(
  order: {
    channel: Channel;
    type: FulfillmentType;
    customer: Pick<OrderCustomer, 'phone'> | null | undefined;
    fileHasPhone?: boolean;
  },
  rules: OrderRules = DEFAULT_ORDER_RULES,
): CustomerRequirementRefusal | undefined {
  if (!rules.requireCustomer) return undefined;
  if (!STAFF_CHANNELS.has(order.channel) || !NEEDS_PHONE.has(order.type)) return undefined;
  if (!order.customer) return 'ORDER_CUSTOMER_REQUIRED';
  if (order.customer.phone === undefined && order.fileHasPhone !== true)
    return 'ORDER_CUSTOMER_PHONE_REQUIRED';
  return undefined;
}
