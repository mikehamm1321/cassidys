import type { FulfillmentStatus } from '@cassidys/contracts';
import { businessDate } from '../time/business-date';

/**
 * Q-79 (owner, 2026-11-22): an order belongs to the business day it is MADE on and takes its
 * number from that day's counter. An order sent today for a later business day has no number
 * and no business day until its day's first release (the morning paper or the kitchen send),
 * or until it is started early (then it is made today).
 */
export interface NumberingShop {
  timeZone: string;
  /** Business-day cutoff, "HH:MM" (Q-14). */
  cutoff: string;
}

export type NumberingDecision =
  /** Give it the next number of `businessDate` now. */
  | { kind: 'NUMBER'; businessDate: string }
  /** Sent for a later business day: no number yet. */
  | { kind: 'WAIT' }
  /**
   * Has its number (kept even when moved to a later day: an assigned business date never
   * changes), or is a draft or cancelled (never numbered).
   */
  | { kind: 'KEEP' };

/** Is `scheduledAt` on a business day after today's? */
export function forLaterBusinessDay(
  scheduledAt: string | null | undefined,
  now: Date,
  shop: NumberingShop,
): boolean {
  if (scheduledAt === undefined || scheduledAt === null) return false;
  return (
    businessDate(new Date(scheduledAt), shop.timeZone, shop.cutoff) >
    businessDate(now, shop.timeZone, shop.cutoff)
  );
}

export function numberingDecision(
  order: {
    fulfillmentStatus: FulfillmentStatus;
    displayNumber: number | null;
    scheduledAt: string | undefined;
  },
  now: Date,
  shop: NumberingShop,
): NumberingDecision {
  const { fulfillmentStatus: status } = order;
  if (status === 'DRAFT' || status === 'CANCELLED' || order.displayNumber !== null)
    return { kind: 'KEEP' };
  // Only an order still waiting is "for later"; once started it is made today.
  if (status === 'ACCEPTED' && forLaterBusinessDay(order.scheduledAt, now, shop))
    return { kind: 'WAIT' };
  return { kind: 'NUMBER', businessDate: businessDate(now, shop.timeZone, shop.cutoff) };
}

// Plain spaces: newer ICU puts a narrow no-break space before "PM", which a printer lacks.
const parts = (at: Date, timeZone: string | undefined, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-US', { ...(timeZone === undefined ? {} : { timeZone }), ...options })
    .format(at)
    .replace(/\s/gu, ' ');

/**
 * What staff call an order: "#57", or, before it has a number, its day and time and the
 * customer's name ("Sat 6:00 PM · Dana"). `long` names the date ("Order for Sat Nov 21,
 * 6:00 PM"), for a receipt or a ticket read days ahead.
 */
export function orderLabel(
  order: {
    displayNumber: number | null;
    scheduledAt: string | null | undefined;
    customerName?: string | null | undefined;
  },
  /** The shop's time zone; absent, this device's. */
  shop: { timeZone?: string | undefined },
  options: { long?: boolean } = {},
): string {
  if (order.displayNumber !== null) return `#${String(order.displayNumber)}`;
  const at =
    order.scheduledAt === undefined || order.scheduledAt === null
      ? undefined
      : new Date(order.scheduledAt);
  const valid = at !== undefined && Number.isFinite(at.getTime()) ? at : undefined;
  const time =
    valid === undefined
      ? undefined
      : parts(valid, shop.timeZone, { hour: 'numeric', minute: '2-digit', hour12: true });
  if (options.long === true && valid !== undefined && time !== undefined) {
    const day = parts(valid, shop.timeZone, { weekday: 'short', month: 'short', day: 'numeric' });
    // "Sat, Nov 21" from Intl; the receipt reads "Sat Nov 21".
    return `Order for ${day.replace(',', '')}, ${time}`;
  }
  const when =
    valid === undefined
      ? undefined
      : `${parts(valid, shop.timeZone, { weekday: 'short' })} ${time ?? ''}`;
  const name = order.customerName?.trim();
  const label = [when, name === '' ? undefined : name].filter((p) => p !== undefined).join(' · ');
  return label === '' ? '—' : label;
}
