import type { OrderSnapshot } from '@cassidys/contracts';
import { cents, formatCents } from '@cassidys/domain';
import type { TakenPayment } from '../outbox/types';
import { formatShopTime } from '../shell/shopTime';

/**
 * R-76: a payment a cashier took while the order could not reach the hub (Finish & pay
 * whose send only queued, or the Pay sheet on an order with changes still waiting). The hub
 * has nothing to record it on, so nothing is recorded; until now a toast or a line on the
 * sheet said so and then nothing did. Each one is kept on this terminal (the outbox database,
 * so a reload or a restart keeps it) and shown on every screen and on the Orders board.
 *
 * It is a reminder, never money: the terminal records nothing by itself, and the amount is
 * what the cashier entered against the hub's total, never worked out here. It is never
 * removed by itself either: an order the hub shows "paid" may have been paid a second time
 * on another terminal, and only a person can tell (independent review, 2026-11-23).
 */

/** The list with this payment noted; a second note for the same order replaces the first. */
export function withTaken(list: readonly TakenPayment[], taken: TakenPayment): TakenPayment[] {
  return [...list.filter((t) => t.orderId !== taken.orderId), taken];
}

/** The list without this order's note (a person removed the reminder). */
export function withoutTaken(list: readonly TakenPayment[], orderId: string): TakenPayment[] {
  return list.filter((t) => t.orderId !== orderId);
}

/** What the store holds and what was noted since it was read: the newer note of an order wins. */
export function mergeTaken(
  stored: readonly TakenPayment[],
  sinceLoad: readonly TakenPayment[],
): TakenPayment[] {
  return sinceLoad.reduce<TakenPayment[]>((list, t) => withTaken(list, t), [...stored]);
}

export function takenFor(list: readonly TakenPayment[], orderId: string): TakenPayment | undefined {
  return list.find((t) => t.orderId === orderId);
}

/** As much of the hub's order as the reminder's words need. */
export type HubView = Pick<OrderSnapshot, 'displayNumber' | 'fulfillmentStatus' | 'paymentStatus'>;

/**
 * Where a noted payment stands:
 * - `waiting`: the order has changes still waiting on this terminal;
 * - `refused`: the hub refused the order for good, or does not know it;
 * - `asking`: the hub has not been asked yet (or cannot be, right now);
 * - `owes`, `partPaid`, `paid`, `noCharge`: the hub's payment state of the order;
 * - `cancelled`: the order was cancelled;
 * - `check`: refunded or disputed.
 */
export type TakenState =
  | 'waiting'
  | 'refused'
  | 'asking'
  | 'owes'
  | 'partPaid'
  | 'paid'
  | 'noCharge'
  | 'cancelled'
  | 'check';

export function takenState(where: {
  waiting: boolean;
  refused: boolean;
  hub: HubView | undefined;
}): TakenState {
  if (where.refused) return 'refused';
  if (where.waiting) return 'waiting';
  if (where.hub === undefined) return 'asking';
  if (where.hub.fulfillmentStatus === 'CANCELLED') return 'cancelled';
  switch (where.hub.paymentStatus) {
    case 'UNPAID':
      return 'owes';
    case 'PARTIALLY_PAID':
      return 'partPaid';
    case 'PAID':
      return 'paid';
    case 'COMPED':
      return 'noCharge';
    default:
      return 'check';
  }
}

/** The hub has the order, so it can be opened from the reminder. */
export function canOpen(state: TakenState): boolean {
  return state !== 'waiting' && state !== 'refused' && state !== 'asking';
}

const METHOD = { CASH: 'Cash', CREDIT: 'Credit' } as const;

/** "Cash taken, not recorded": the words on an order's row of the Orders board. */
export function takenBadge(taken: TakenPayment): string {
  return `${METHOD[taken.method]} taken, not recorded`;
}

function clock(iso: string): string {
  return Number.isNaN(new Date(iso).getTime()) ? '' : formatShopTime(iso);
}

function itemsText(items: readonly string[]): string {
  const shown = items.slice(0, 2).join(', ');
  return items.length > 2 ? `${shown} and ${String(items.length - 2)} more` : shown;
}

/**
 * One line that finds the money and the order, e.g.
 * "Cash, $9.32, taken at 6:42 PM by Dana, order #7: Bread Sticks". The amount is what was
 * entered on the sheet; whatever is not known is left out.
 */
export function takenLine(taken: TakenPayment, hub?: HubView): string {
  const amount = taken.amountCents === null ? '' : `, ${formatCents(cents(taken.amountCents))}`;
  const time = clock(taken.takenAt);
  const when = time === '' ? '' : `, taken at ${time}`;
  const who = taken.takenBy === '' ? '' : ` by ${taken.takenBy}`;
  const number =
    hub === undefined || hub.displayNumber === null ? '' : `, order #${String(hub.displayNumber)}`;
  const items = taken.items.length === 0 ? '' : `: ${itemsText(taken.items)}`;
  return `${METHOD[taken.method]}${amount}${when}${who}${number}${items}`;
}

/** What to do about it, by where the order stands. */
export const TAKEN_ADVICE: Record<TakenState, string> = {
  waiting:
    'The order has not reached the hub yet. Record the payment from Orders (F9) once it has.',
  refused:
    'The hub did not take this order, so there is nothing to record the payment on. Keep the money aside and tell a manager.',
  asking: 'The hub has not answered about this order yet.',
  owes: 'The order has reached the hub and shows unpaid. Open it and record the payment.',
  partPaid:
    'The hub shows part of this order paid. If this payment is the part recorded, remove this reminder. If not, open the order and record it.',
  paid: 'The hub now shows this order paid. If that is this payment, remove this reminder. If the customer has paid twice, give one payment back first.',
  noCharge:
    'The hub shows no charge on this order. Give the money back, then remove this reminder.',
  cancelled:
    'This order was cancelled. Give the money back, or tell a manager if the shop keeps it, then remove this reminder.',
  check:
    'The hub shows a refund or a dispute on this order. Check its payments with a manager before removing this reminder.',
};
