/**
 * Which orders on the board belong to today's business day and which are older.
 *
 * The hub stamps every order with its business date ("2026-11-13": the day the shop counts it
 * in, which runs to the cutoff, 4 AM by default). The hub does not tell the POS the cutoff or
 * today's business date, so the board works it out: the calendar date in the shop's time zone,
 * counted from the cutoff. If the shop's cutoff is changed on the hub this constant is the one
 * place to follow it. An order with no business date yet (a draft not yet sent) counts as today.
 */
import type { OrderSummary } from '@cassidys/contracts';
import { shopTimeZone } from '../shell/shopTime';

/** The shop's default business-day cutoff (04:00). */
export const BUSINESS_DAY_CUTOFF_HOURS = 4;

/** Today's business date ("YYYY-MM-DD") for this instant, in the shop zone. */
export function businessToday(now: Date, zone?: string): string {
  const timeZone = shopTimeZone(zone);
  const shifted = new Date(now.getTime() - BUSINESS_DAY_CUTOFF_HOURS * 3_600_000);
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(shifted);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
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

/** Today's orders and the ones from earlier days; each keeps the hub's order. Nothing is dropped. */
export function groupByBusinessDay(orders: readonly OrderSummary[], today: string): BoardGroups {
  const groups: BoardGroups = { today: [], earlier: [] };
  for (const order of orders) {
    (order.businessDate !== null && order.businessDate < today
      ? groups.earlier
      : groups.today
    ).push(order);
  }
  return groups;
}
