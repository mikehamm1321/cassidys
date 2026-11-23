import type { Channel, DayOfWeek, FulfillmentType, MenuDocument } from '@cassidys/contracts';
import { previousDay, type LocalParts } from './time';

/**
 * Last-order times (owner, 2026-11-14: "on weekdays we stop taking orders for delivery at
 * 9pm, and all orders at 9:50 pm"). Pure: the local day and time come in; nothing here
 * reads a clock, and no UTC offset is added or subtracted, so a daylight-saving change
 * cannot move a limit.
 */

/** The business-day cut-off (BLUEPRINT §8.2, Q-14): before it, an order belongs to last night. */
const CUT_OFF = '04:00';

/** Who is refused after the time. The counter and a staff-keyed phone order never are. */
const REFUSED_CHANNELS: ReadonlySet<Channel> = new Set(['WEB', 'AI_PHONE', 'MARKETPLACE']);

export const refusesAfterLastOrder = (channel: Channel): boolean => REFUSED_CHANNELS.has(channel);

/**
 * Who is refused outside the opening hours: the same channels (Q-27, owner 2026-11-23). One
 * list on purpose, so the two rules cannot drift apart.
 */
export const refusesWhenClosed = refusesAfterLastOrder;

export interface LastOrderLimit {
  /** The night the order belongs to. */
  day: DayOfWeek;
  /** HH:MM; orders are taken until it, not at it. */
  time: string;
  /** Which limit applied: the delivery one only when it is the earlier one. */
  kind: 'ALL' | 'DELIVERY';
}

/** The limit for this local moment and order type, or undefined when there is none. */
export function lastOrderLimit(
  lastOrder: MenuDocument['lastOrder'],
  local: LocalParts,
  fulfillmentType: FulfillmentType,
): LastOrderLimit | undefined {
  const day = local.time < CUT_OFF ? previousDay(local.day) : local.day;
  const entry = lastOrder[day];
  if (entry === undefined) return undefined;
  if (
    fulfillmentType === 'DELIVERY' &&
    entry.delivery !== undefined &&
    entry.delivery < entry.allOrders
  )
    return { day, time: entry.delivery, kind: 'DELIVERY' };
  return { day, time: entry.allOrders, kind: 'ALL' };
}

/**
 * Is this moment past the limit? A time under the cut-off belongs to the night before, so
 * 00:30 after a 21:50 limit is past it, and a limit written after midnight (01:00) still
 * allows 00:30. Returns the limit that was passed, or undefined when the order is on time.
 */
export function pastLastOrder(
  lastOrder: MenuDocument['lastOrder'],
  local: LocalParts,
  fulfillmentType: FulfillmentType,
): LastOrderLimit | undefined {
  const limit = lastOrderLimit(lastOrder, local, fulfillmentType);
  if (limit === undefined) return undefined;
  const small = (t: string): boolean => t < CUT_OFF;
  // Put both on one night's clock: small hours come after the evening.
  const rank = (t: string): string => (small(t) ? `1${t}` : `0${t}`);
  return rank(local.time) >= rank(limit.time) ? limit : undefined;
}

/** "21:00" → "9:00 pm". */
export function clockText(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/** The plain sentence shown to a customer or read by the phone agent. */
export function lastOrderMessage(limit: LastOrderLimit): string {
  return `We stop taking ${limit.kind === 'DELIVERY' ? 'delivery ' : ''}orders at ${clockText(limit.time)}`;
}
