/**
 * Which orders on the board belong to today's business day and which are older.
 *
 * The hub stamps every order with its business date ("2026-11-13": the day the shop counts it
 * in, which runs to the cutoff, 4 AM by default). The board works out today's the same way the
 * hub does (`businessDate` in `@cassidys/domain`): the calendar date in the shop's time zone,
 * where local times before the cutoff still belong to the day before. The zone and the cutoff
 * are the ones the hub's health answer gave (backlog 14); 04:00 until it has answered. An order
 * with no business date yet counts as today, except a sent order for a time on an earlier day
 * (taken ahead, its day came but it was never numbered): it goes under its scheduled day.
 */
import type { OrderSummary } from '@cassidys/contracts';
import { businessDate } from '@cassidys/domain';
import { shopBusinessDayCutoff, shopTimeZone } from '../shell/shopTime';

/** Today's business date ("YYYY-MM-DD") for this instant, in the shop zone, from the shop's cutoff. */
export function businessToday(now: Date, zone?: string, cutoff?: string): string {
  // No zone from the hub yet: the device's own, as every other screen does.
  const timeZone = shopTimeZone(zone) ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return businessDate(now, timeZone, cutoff ?? shopBusinessDayCutoff());
}

/** "Fri, Nov 13" for a business date. The date is a label, so no zone shifts it. */
export function formatBusinessDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined || [y, m, d].some(Number.isNaN))
    return date;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export interface BoardGroups {
  today: OrderSummary[];
  earlier: OrderSummary[];
}

/** The business day an order belongs on: its own, or its scheduled day if sent but unnumbered. */
export function boardDay(order: OrderSummary, today: string): string {
  if (order.businessDate !== null) return order.businessDate;
  if (order.fulfillmentStatus === 'DRAFT' || order.scheduledAt === null) return today;
  return businessToday(new Date(order.scheduledAt), order.scheduleTimeZone);
}

/** Today's orders and the ones from earlier days; each keeps the hub's order. Nothing is dropped. */
export function groupByBusinessDay(orders: readonly OrderSummary[], today: string): BoardGroups {
  const groups: BoardGroups = { today: [], earlier: [] };
  for (const order of orders) {
    (boardDay(order, today) < today ? groups.earlier : groups.today).push(order);
  }
  return groups;
}
