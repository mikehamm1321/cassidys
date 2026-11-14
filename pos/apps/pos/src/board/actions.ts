import type {
  FulfillmentAction,
  FulfillmentStatus,
  FulfillmentType,
  PaymentStatus,
} from '@cassidys/contracts';
import { LIFECYCLE } from '@cassidys/domain';

/** The lifecycle step each board button sends, in the order the buttons appear. */
const STEPS: readonly {
  action: FulfillmentAction;
  event: keyof typeof LIFECYCLE;
  label: string;
}[] = [
  { action: 'FIRE', event: 'OrderFired', label: 'Fire to kitchen' },
  { action: 'READY', event: 'OrderReady', label: 'Ready' },
  { action: 'PICKED_UP', event: 'OrderPickedUp', label: 'Picked up' },
  { action: 'SERVED', event: 'OrderServed', label: 'Served' },
  { action: 'OUT_FOR_DELIVERY', event: 'OrderOutForDelivery', label: 'Out for delivery' },
  { action: 'DELIVERED', event: 'OrderDelivered', label: 'Delivered' },
  { action: 'COMPLETED', event: 'OrderCompleted', label: 'Complete' },
];

export interface BoardAction {
  action: FulfillmentAction;
  label: string;
}

/**
 * The steps an order can take next, read from the same lifecycle table the hub
 * enforces (`LIFECYCLE`, ADR-0005), so the board never offers a button the hub
 * would refuse for the status or the order type. Payment gates (COMPLETED
 * needs PAID or COMPED) are the hub's to apply; the button shows its answer.
 */
export function boardActions(status: FulfillmentStatus, type: FulfillmentType): BoardAction[] {
  return STEPS.filter((step) => {
    const transition = LIFECYCLE[step.event];
    if (!transition.from.includes(status)) return false;
    return transition.only === undefined || transition.only.includes(type);
  }).map(({ action, label }) => ({ action, label }));
}

export const STATUS_LABEL: Readonly<Record<FulfillmentStatus, string>> = {
  DRAFT: 'Draft',
  ACCEPTED: 'Accepted',
  IN_PRODUCTION: 'In the kitchen',
  READY: 'Ready',
  PICKED_UP: 'Picked up',
  SERVED: 'Served',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

/**
 * The money word on a board row and its sheet, read straight from the payment status the hub
 * sends (no arithmetic here). "Unpaid" only once an order is sent and not cancelled: an order
 * put on hold at Finish & pay is then paid from the board (wave 18). "Partly paid" shows at any
 * stage, as it did before.
 */
export function owedLabel(status: FulfillmentStatus, payment: PaymentStatus): string | null {
  if (payment === 'PARTIALLY_PAID') return 'Partly paid';
  if (payment === 'UNPAID' && status !== 'DRAFT' && status !== 'CANCELLED') return 'Unpaid';
  return null;
}

export const TYPE_LABEL: Readonly<Record<FulfillmentType, string>> = {
  DELIVERY: 'Delivery',
  PICKUP: 'Pickup',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};
