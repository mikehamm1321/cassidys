import type { LocalOrder } from '../../outbox/types';

/**
 * The "Finish order" step (Q-67): when the cashier presses Finish & pay, the order type is
 * asked if it was not chosen yet, then what that type needs, and then the Finish & pay
 * sheet opens (wave 17). Nothing is sent before that sheet's Done.
 */
export type FinishStep = 'type' | 'table' | 'schedule' | 'customer' | 'delivery' | 'go';

export interface FinishProgress {
  /** The cashier picked the order type (here, earlier on the ticket, or by a start key). */
  typeChosen: boolean;
  /** The delivery details (address check and fee) were shown and the cashier went on. */
  deliveryReviewed: boolean;
  /** The customer sheet was used in this step (its answer may still wait for the hub). */
  customerAsked: boolean;
}

/** Orders typed in at the shop. The website and phone assistant bring their own contact. */
const STAFF_CHANNELS = new Set(['COUNTER', 'PHONE']);

/**
 * What the screen asks next. The hub refuses a staff pickup or dine-in order without a
 * customer who has a phone (ORDER_CUSTOMER_REQUIRED, ORDER_CUSTOMER_PHONE_REQUIRED) and a
 * delivery without an address; this only asks first, so the cashier is not refused.
 */
export function nextFinishStep(order: LocalOrder, progress: FinishProgress): FinishStep {
  const channel = order.snapshot?.channel ?? 'COUNTER';
  if (!STAFF_CHANNELS.has(channel)) return 'go';
  if (!progress.typeChosen) return 'type';
  switch (order.fulfillment.type) {
    case 'DELIVERY':
      return progress.deliveryReviewed ? 'go' : 'delivery';
    case 'PICKUP':
    case 'DINE_IN': {
      if (order.snapshot?.customer?.phone !== undefined && order.customerSelectionPending !== true)
        return 'go';
      // Q-94: a name and phone typed while the hub was away are on the order, waiting with it.
      if (order.typedCustomer !== undefined) return 'go';
      // A choice still waiting for the hub (hub away): the hub decides when it replays.
      const waiting = order.queued > 0 || order.customerSelectionPending === true;
      return waiting && progress.customerAsked ? 'go' : 'customer';
    }
    default:
      return 'go';
  }
}

/** Hub refusals the Finish order step answers by asking for the customer again. */
export const CUSTOMER_REFUSALS: ReadonlySet<string> = new Set([
  'ORDER_CUSTOMER_REQUIRED',
  'ORDER_CUSTOMER_PHONE_REQUIRED',
]);
