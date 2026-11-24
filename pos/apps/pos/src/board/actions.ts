import type {
  FulfillmentAction,
  FulfillmentStatus,
  FulfillmentType,
  PaymentStatus,
  Permission,
} from '@cassidys/contracts';
import { LIFECYCLE } from '@cassidys/domain';

/**
 * The lifecycle step each board button sends, in the order the buttons appear, and who may
 * take it: the hub's `ACTION_PERMISSION` (apps/api/src/orders/service.ts, Q-83), which refuses
 * anyone else with no manager PIN to offer. `who` is the plain line shown instead.
 */
const STEPS: readonly {
  action: FulfillmentAction;
  event: keyof typeof LIFECYCLE;
  label: string;
  permission: Permission;
  who: string;
}[] = [
  {
    action: 'FIRE',
    event: 'OrderFired',
    label: 'Fire to kitchen',
    permission: 'ORDER_CREATE',
    who: 'A cashier or a manager sends this to the kitchen.',
  },
  {
    action: 'READY',
    event: 'OrderReady',
    label: 'Ready',
    permission: 'KITCHEN_BUMP',
    who: 'The kitchen or a manager marks this ready.',
  },
  {
    action: 'PICKED_UP',
    event: 'OrderPickedUp',
    label: 'Picked up',
    permission: 'ORDER_EDIT',
    who: 'A cashier or a manager marks this picked up.',
  },
  {
    action: 'SERVED',
    event: 'OrderServed',
    label: 'Served',
    permission: 'ORDER_EDIT',
    who: 'A cashier or a manager marks this served.',
  },
  {
    action: 'OUT_FOR_DELIVERY',
    event: 'OrderOutForDelivery',
    label: 'Out for delivery',
    permission: 'DELIVERY_DISPATCH',
    who: 'A driver or a manager marks this out for delivery.',
  },
  {
    action: 'DELIVERED',
    event: 'OrderDelivered',
    label: 'Delivered',
    permission: 'DELIVERY_DISPATCH',
    who: 'A driver or a manager marks this delivered.',
  },
  {
    action: 'COMPLETED',
    event: 'OrderCompleted',
    label: 'Complete',
    permission: 'ORDER_EDIT',
    who: 'A cashier or a manager marks this complete.',
  },
];

export interface BoardAction {
  action: FulfillmentAction;
  label: string;
}

const legal = (status: FulfillmentStatus, type: FulfillmentType) =>
  STEPS.filter((step) => {
    const transition = LIFECYCLE[step.event];
    if (!transition.from.includes(status)) return false;
    return transition.only === undefined || transition.only.includes(type);
  });

/**
 * The steps an order can take next, read from the same lifecycle table the hub
 * enforces (`LIFECYCLE`, ADR-0005), so the board never offers a button the hub
 * would refuse for the status or the order type. With the signed-in person's
 * `permissions`, only the steps they may take (absent: not known, all of them).
 * Payment gates (COMPLETED needs PAID or COMPED) are the hub's to apply; the
 * button shows its answer.
 */
export function boardActions(
  status: FulfillmentStatus,
  type: FulfillmentType,
  permissions?: readonly string[],
): BoardAction[] {
  return legal(status, type)
    .filter((step) => permissions === undefined || permissions.includes(step.permission))
    .map(({ action, label }) => ({ action, label }));
}

/** One plain line per next step this person may not take: who does it instead. */
export function stepsForOthers(
  status: FulfillmentStatus,
  type: FulfillmentType,
  permissions?: readonly string[],
): string[] {
  if (permissions === undefined) return [];
  return [
    ...new Set(
      legal(status, type)
        .filter((step) => !permissions.includes(step.permission))
        .map((step) => step.who),
    ),
  ];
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
