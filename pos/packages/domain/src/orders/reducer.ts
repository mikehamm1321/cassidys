import type {
  Cart,
  Fulfillment,
  FulfillmentStatus,
  OrderEventBody,
  PaymentStatus,
  PricingContext,
  PromiseEstimate,
  OrderCustomer,
  DeliveryResolution,
} from '@cassidys/contracts';
import type { DeliveryUncheckedReason } from '@cassidys/contracts';
import {
  EDITABLE_STATUSES,
  isLifecycleEvent,
  nextStatus,
  type LifecycleRefusal,
} from './lifecycle';

/**
 * Pure order reducer (ADR-0005). Folds order events into the editable state
 * (channel, fulfillment, cart, statuses). Pricing is not done here: the caller
 * prices the resulting cart with the pricing engine and stores the quote with
 * the revision. Invalid events throw an OrderEventError naming the event.
 */

export type OrderEventErrorCode =
  | 'NOT_DRAFTED'
  | 'ALREADY_DRAFTED'
  | 'LINE_NOT_FOUND'
  | 'DUPLICATE_LINE'
  | 'LINE_ID_MISMATCH'
  | 'COUPON_ALREADY_APPLIED'
  | 'COUPON_NOT_APPLIED'
  | 'NO_MANUAL_DISCOUNT'
  | 'ORDER_CLOSED'
  | 'CUSTOMER_SELECTION_UNRESOLVED'
  | 'REPEAT_NEEDS_EMPTY_DRAFT'
  | 'DELIVERY_NOT_CONFIRMABLE'
  | LifecycleRefusal;

export class OrderEventError extends Error {
  override readonly name = 'OrderEventError';
  constructor(
    readonly code: OrderEventErrorCode,
    message: string,
    /** Index of the offending event in the batch, when known. */
    readonly eventIndex?: number,
  ) {
    super(message);
  }
}

export interface OrderState {
  delivery?: DeliveryResolution | null;
  customer?: OrderCustomer | null;
  promise?: PromiseEstimate;
  channel: PricingContext['channel'];
  fulfillment: Fulfillment;
  cart: Cart;
  fulfillmentStatus: FulfillmentStatus;
  /** Derived from confirmed internal payment events (§8.4). */
  paymentStatus: PaymentStatus;
}

/** Events that change what the customer pays (the caller re-prices after them). */
export const CART_EVENT_TYPES: ReadonlySet<OrderEventBody['type']> = new Set([
  'OrderDrafted',
  'LineAdded',
  'LineChanged',
  'LineVoided',
  'AdjustmentApplied',
  'AdjustmentRemoved',
  'ComplimentaryChanged',
  'FulfillmentSet',
  'CustomerAssigned',
  'PreviousOrderRepeated',
  // Note 9: a confirmed address is priced with its zone's fee.
  'DeliveryAreaConfirmed',
]);

/** Start a state from the first event, which must be OrderDrafted. */
export function initialOrderState(event: OrderEventBody): OrderState {
  if (event.type !== 'OrderDrafted') {
    throw new OrderEventError(
      'NOT_DRAFTED',
      `An order starts with OrderDrafted, not ${event.type}`,
    );
  }
  assertUniqueLineIds(event.cart);
  return {
    channel: event.channel,
    fulfillment: event.fulfillment,
    cart: event.cart,
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
  };
}

/** Apply one event. Returns a new state; never mutates the input. */
export function applyOrderEvent(state: OrderState, event: OrderEventBody): OrderState {
  if (event.type === 'OrderTenderCorrected') {
    if (
      state.fulfillmentStatus !== 'COMPLETED' ||
      state.paymentStatus !== 'PAID' ||
      state.fulfillment.type === 'DELIVERY'
    )
      throw new OrderEventError(
        'ORDER_CLOSED',
        'Only a completed, paid counter order can have its tender corrected',
      );
    return { ...state };
  }
  if (
    event.type === 'OrderCashCaptured' ||
    event.type === 'OrderCardCaptured' ||
    event.type === 'OrderExternalCardRecorded' ||
    // ADR-0019: credit off the customer's file pays like any capture (PAID, never COMPED).
    event.type === 'OrderCustomerCreditRecorded'
  ) {
    if (
      ['DRAFT', 'CANCELLED', 'COMPLETED'].includes(state.fulfillmentStatus) ||
      !['UNPAID', 'PARTIALLY_PAID'].includes(state.paymentStatus)
    )
      throw new OrderEventError('ORDER_CLOSED', 'This order cannot receive a payment capture');
    return {
      ...state,
      paymentStatus: event.capturedCents === event.totalCents ? 'PAID' : 'PARTIALLY_PAID',
    };
  }
  if (event.type === 'OrderPaymentReversed') {
    // M6-T06b: a recorded payment is taken back; the order owes it again. Never on a
    // completed order (it could not be paid again), nor on one that was refunded.
    if (
      ['DRAFT', 'COMPLETED'].includes(state.fulfillmentStatus) ||
      !['PAID', 'PARTIALLY_PAID'].includes(state.paymentStatus)
    )
      throw new OrderEventError('ORDER_CLOSED', 'This order has no recorded payment to undo');
    return { ...state, paymentStatus: event.capturedCents === 0 ? 'UNPAID' : 'PARTIALLY_PAID' };
  }
  if (event.type === 'OrderTenderRefunded' && state.fulfillmentStatus !== 'COMPLETED')
    throw new OrderEventError('ORDER_CLOSED', 'Only a completed sale can have a recorded refund');
  if (event.type === 'OrderCardRefunded' || event.type === 'OrderTenderRefunded') {
    // M6-T09: money already captured goes back, in any fulfillment state (a cancelled or
    // completed order is where most refunds land). Never on an order with a balance open.
    if (
      state.fulfillmentStatus === 'DRAFT' ||
      !['PAID', 'PARTIALLY_REFUNDED'].includes(state.paymentStatus)
    )
      throw new OrderEventError('ORDER_CLOSED', 'This order has no captured payment to refund');
    return {
      ...state,
      paymentStatus:
        event.refundedCents === event.capturedCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
    };
  }
  if (event.type === 'OrderDrafted') {
    throw new OrderEventError('ALREADY_DRAFTED', 'This order has already been drafted');
  }
  if (isLifecycleEvent(event.type)) {
    const outcome = nextStatus(event.type, state.fulfillmentStatus, {
      fulfillmentType: state.fulfillment.type,
      paymentStatus: state.paymentStatus,
    });
    if (!outcome.ok) throw new OrderEventError(outcome.code, outcome.message);
    return {
      ...state,
      fulfillmentStatus: outcome.to,
      ...(event.type === 'OrderSubmitted' && event.promise ? { promise: event.promise } : {}),
    };
  }
  if (!EDITABLE_STATUSES.includes(state.fulfillmentStatus)) {
    throw new OrderEventError(
      'ORDER_CLOSED',
      `A ${state.fulfillmentStatus.toLowerCase().replaceAll('_', ' ')} order cannot be changed`,
    );
  }
  switch (event.type) {
    case 'DeliveryZoneResolved': {
      const { deliveryZoneId: _oldZone, ...fulfillment } = state.fulfillment;
      const match = event.delivery?.eligibility;
      return {
        ...state,
        delivery: event.delivery,
        fulfillment:
          match?.status === 'MATCH' && fulfillment.type === 'DELIVERY'
            ? { ...fulfillment, deliveryZoneId: match.zoneId }
            : fulfillment,
      };
    }
    case 'DeliveryAreaConfirmed':
      return confirmDeliveryArea(state, event.reason);
    case 'PreviousOrderRepeated':
      if (
        state.fulfillmentStatus !== 'DRAFT' ||
        state.cart.lines.length ||
        state.cart.couponCodes.length ||
        state.cart.manualDiscount ||
        state.cart.declinedComplimentary.length
      )
        throw new OrderEventError(
          'REPEAT_NEEDS_EMPTY_DRAFT',
          'Repeating an order needs an empty draft',
        );
      assertUniqueLineIds(event.cart);
      return withCart(state, event.cart);
    case 'PromiseEstimated':
      return { ...state, promise: event.promise };
    case 'LineAdded': {
      if (findLine(state.cart, event.line.lineId) !== undefined) {
        throw new OrderEventError('DUPLICATE_LINE', `Line "${event.line.lineId}" already exists`);
      }
      return withCart(state, { ...state.cart, lines: [...state.cart.lines, event.line] });
    }
    case 'LineChanged': {
      if (event.line.lineId !== event.lineId) {
        throw new OrderEventError(
          'LINE_ID_MISMATCH',
          `LineChanged for "${event.lineId}" carries a line with id "${event.line.lineId}"`,
        );
      }
      const index = indexOfLine(state.cart, event.lineId);
      const lines = state.cart.lines.slice();
      lines[index] = event.line;
      return withCart(state, { ...state.cart, lines });
    }
    case 'LineVoided': {
      const index = indexOfLine(state.cart, event.lineId);
      return withCart(state, {
        ...state.cart,
        lines: state.cart.lines.filter((_, i) => i !== index),
      });
    }
    case 'AdjustmentApplied': {
      if (event.adjustment.kind === 'COUPON') {
        const code = event.adjustment.code.toUpperCase();
        if (state.cart.couponCodes.some((c) => c.toUpperCase() === code)) {
          throw new OrderEventError('COUPON_ALREADY_APPLIED', `${code} is already on this order`);
        }
        return withCart(state, {
          ...state.cart,
          couponCodes: [...state.cart.couponCodes, event.adjustment.code],
        });
      }
      return withCart(state, { ...state.cart, manualDiscount: event.adjustment.discount });
    }
    case 'AdjustmentRemoved': {
      if (event.adjustment.kind === 'COUPON') {
        const code = event.adjustment.code.toUpperCase();
        if (!state.cart.couponCodes.some((c) => c.toUpperCase() === code)) {
          throw new OrderEventError('COUPON_NOT_APPLIED', `${code} is not on this order`);
        }
        return withCart(state, {
          ...state.cart,
          couponCodes: state.cart.couponCodes.filter((c) => c.toUpperCase() !== code),
        });
      }
      if (state.cart.manualDiscount === undefined) {
        throw new OrderEventError('NO_MANUAL_DISCOUNT', 'There is no manual discount to remove');
      }
      const { manualDiscount: _removed, ...cart } = state.cart;
      return withCart(state, cart);
    }
    case 'ComplimentaryChanged': {
      const others = state.cart.declinedComplimentary.filter((id) => id !== event.ruleId);
      return withCart(state, {
        ...state.cart,
        declinedComplimentary: event.declined ? [...others, event.ruleId] : others,
      });
    }
    case 'FulfillmentSet':
      return { ...state, fulfillment: event.fulfillment };
    case 'CustomerAssigned':
      return { ...state, customer: event.customer };
    case 'CustomerSelected':
    case 'CustomerTyped':
      throw new OrderEventError(
        'CUSTOMER_SELECTION_UNRESOLVED',
        'Customer selection must be resolved by the hub',
      );
  }
}

/** Fold a batch; the error carries the index of the event that failed. */
export function applyOrderEvents(state: OrderState, events: readonly OrderEventBody[]): OrderState {
  let next = state;
  events.forEach((event, i) => {
    try {
      next = applyOrderEvent(next, event);
    } catch (error) {
      if (error instanceof OrderEventError && error.eventIndex === undefined) {
        throw new OrderEventError(error.code, error.message, i);
      }
      throw error;
    }
  });
  return next;
}

/** Rebuild the state from a full stream (first event OrderDrafted). */
export function replayOrder(events: readonly OrderEventBody[]): OrderState {
  const [first, ...rest] = events;
  if (first === undefined) throw new OrderEventError('NOT_DRAFTED', 'No events to replay');
  return applyOrderEvents(initialOrderState(first), rest);
}

/**
 * Owner's note 9: staff confirmed on the map an address the hub could not check. Taken only
 * where the hub's last check offered it (`confirmable`, for the reason the cashier saw) and for
 * the address now on the order; the same confirmation again changes nothing. The hub then
 * prices the delivery with the single zone's fee (prepareDeliveryPreview).
 */
function confirmDeliveryArea(state: OrderState, reason: DeliveryUncheckedReason): OrderState {
  const delivery = state.delivery;
  const address = state.customer?.address;
  const refuse = (message: string) => new OrderEventError('DELIVERY_NOT_CONFIRMABLE', message);
  if (state.fulfillment.type !== 'DELIVERY' || !delivery || !state.customer || !address)
    throw refuse('There is no delivery address on this order to confirm');
  const confirmed = delivery.staffConfirmation;
  if (
    confirmed?.addressId === address.id &&
    confirmed.customerVersion === state.customer.customerVersion
  )
    return state;
  const eligibility = delivery.eligibility;
  if (
    eligibility.status !== 'BLOCKED' ||
    eligibility.confirmable !== true ||
    eligibility.reason !== reason
  )
    throw refuse('This address cannot be confirmed by staff. Check it again, or choose pickup.');
  return {
    ...state,
    delivery: {
      ...delivery,
      staffConfirmation: {
        reason,
        addressId: address.id,
        customerVersion: state.customer.customerVersion,
      },
    },
  };
}

function withCart(state: OrderState, cart: Cart): OrderState {
  return { ...state, cart };
}

function findLine(cart: Cart, lineId: string): Cart['lines'][number] | undefined {
  return cart.lines.find((l) => l.lineId === lineId);
}

function indexOfLine(cart: Cart, lineId: string): number {
  const index = cart.lines.findIndex((l) => l.lineId === lineId);
  if (index === -1) {
    throw new OrderEventError('LINE_NOT_FOUND', `Line "${lineId}" is not on this order`);
  }
  return index;
}

function assertUniqueLineIds(cart: Cart): void {
  const seen = new Set<string>();
  for (const line of cart.lines) {
    const id = line.lineId;
    if (id === undefined) continue;
    if (seen.has(id)) throw new OrderEventError('DUPLICATE_LINE', `Line "${id}" appears twice`);
    seen.add(id);
  }
}
