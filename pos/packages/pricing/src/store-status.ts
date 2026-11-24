import {
  DayOfWeekSchema,
  type Channel,
  type DayOfWeek,
  type FulfillmentType,
  type MenuDocument,
} from '@cassidys/contracts';
import {
  lastOrderLimit,
  pastLastOrder,
  refusesAfterLastOrder,
  type LastOrderLimit,
} from './engine/last-order';
import { isStoreOpen } from './engine/rules';
import { inTimeWindow, localParts, previousDay, type LocalParts } from './engine/time';

/** A day and time of the coming week, `inDays` from today (0 = later today). */
export interface StoreMoment {
  day: DayOfWeek;
  time: string;
  inDays: number;
}

/** A last-order time: which one applies (the delivery one only when it is earlier). */
export interface StoreLastOrder {
  time: string;
  kind: LastOrderLimit['kind'];
}

/**
 * Whether the shop takes this order now, and when that changes (M7-T08). `open` is
 * exactly what the pricing engine does with an order at this moment, for the same
 * channel and order type: the published hours and, for the channels it applies to,
 * the last-order times.
 */
export interface StoreStatus {
  /** Orders are taken now: inside the hours and before the last-order time. */
  open: boolean;
  /** False when the menu has no hours: the hub then never refuses for the hours alone. */
  hoursKnown: boolean;
  /** While open: when the current hours end ("HH:MM", possibly after midnight). */
  closesAt?: string;
  /** While open: tonight's last-order time, when there is one before the hours end. */
  ordersUntil?: StoreLastOrder;
  /** Not open because tonight's last-order time has passed (the hours may still run). */
  ordersStopped?: StoreLastOrder;
  /** While not open: the next opening by the hours at which orders are taken. */
  opensAt?: StoreMoment;
  /**
   * While not open, when orders are taken again without the hours opening: the business
   * day turns (04:00) inside open hours. Never an opening, so never in `opensAt`.
   */
  ordersResumeAt?: StoreMoment;
}

/** What else the status takes into account; every field optional. */
export interface StoreStatusOptions {
  /** The menu's last-order times (`MenuDocument.lastOrder`); none means no limit. */
  lastOrder?: MenuDocument['lastOrder'];
  /** The order type asked about. Default PICKUP. */
  fulfillmentType?: FulfillmentType;
  /** Who is ordering. Default AI_PHONE (the counter and staff phone are never limited). */
  channel?: Channel;
}

/** The business-day cut-off (engine/last-order.ts): a stopped night resumes here. */
const CUT_OFF = '04:00';
const WEEK = DayOfWeekSchema.options;
const DAY_NAMES: Record<DayOfWeek, string> = {
  MON: 'Monday',
  TUE: 'Tuesday',
  WED: 'Wednesday',
  THU: 'Thursday',
  FRI: 'Friday',
  SAT: 'Saturday',
  SUN: 'Sunday',
};
const dayAfter = (day: DayOfWeek, n: number): DayOfWeek =>
  WEEK[(WEEK.indexOf(day) + n) % WEEK.length] ?? day;
/** One night's clock, as in pastLastOrder: the small hours come after the evening. */
const night = (t: string): string => (t < CUT_OFF ? `1${t}` : `0${t}`);

/**
 * The store's status at `atIso` (M7-T08). Pure, and the same rules the pricing engine
 * refuses orders with: isStoreOpen for the hours (open inside a day's range, or in the
 * small hours of a range that ran past midnight; no hours at all means always open),
 * then, for WEB, AI_PHONE and MARKETPLACE, refusesAfterLastOrder and pastLastOrder.
 * Without `options` the last-order times are not known and only the hours count.
 * For the counter and a staff phone order the engine refuses nothing (Q-27): asked for
 * them, this is the shop's hours as they are, which is what a "closed now" notice needs.
 */
export function storeStatus(
  hours: MenuDocument['hours'],
  atIso: string,
  timeZone: string,
  options: StoreStatusOptions = {},
): StoreStatus {
  const lastOrder = options.lastOrder ?? {};
  const fulfillmentType = options.fulfillmentType ?? 'PICKUP';
  const limited = refusesAfterLastOrder(options.channel ?? 'AI_PHONE');
  const hoursKnown = Object.keys(hours).length > 0;
  const local = localParts(atIso, timeZone);
  const stopped = (at: LocalParts): LastOrderLimit | undefined =>
    limited ? pastLastOrder(lastOrder, at, fulfillmentType) : undefined;
  const accepting = (at: LocalParts): boolean =>
    isStoreOpen(hours, at) && stopped(at) === undefined;

  if (accepting(local)) {
    const closesAt = hoursKnown ? currentClose(hours, local) : undefined;
    const limit = limited ? lastOrderLimit(lastOrder, local, fulfillmentType) : undefined;
    const ordersUntil =
      limit !== undefined && (closesAt === undefined || night(limit.time) < night(closesAt))
        ? { time: limit.time, kind: limit.kind }
        : undefined;
    return {
      open: true,
      hoursKnown,
      ...(closesAt === undefined ? {} : { closesAt }),
      ...(ordersUntil === undefined ? {} : { ordersUntil }),
    };
  }

  const passed = isStoreOpen(hours, local) ? stopped(local) : undefined;
  const base: StoreStatus = {
    open: false,
    hoursKnown,
    ...(passed === undefined ? {} : { ordersStopped: { time: passed.time, kind: passed.kind } }),
  };
  // No hours: orders resume when the business day turns, but the shop has no opening time
  // to give, so none is given (the message asks the caller to call back tomorrow).
  if (!hoursKnown) return base;

  // The next moment orders are taken. Taking orders can only start at an opening or at the
  // cut-off (where tonight's last-order time gives way to tomorrow's), so try those in turn.
  for (let inDays = 0; inDays < WEEK.length + 1; inDays++) {
    const day = dayAfter(local.day, inDays);
    const openings = new Set((hours[day] ?? []).map((r) => r.open));
    const times = [...new Set([...openings, ...(limited ? [CUT_OFF] : [])])]
      .filter((t) => inDays > 0 || t > local.time)
      .sort();
    const time = times.find((t) => accepting({ day, time: t, date: local.date }));
    if (time === undefined) continue;
    const moment = { day, time, inDays };
    return { ...base, ...(openings.has(time) ? { opensAt: moment } : { ordersResumeAt: moment }) };
  }
  return base;
}

/** The end of the open stretch `local` is in (the hours are open at `local`). */
function currentClose(hours: MenuDocument['hours'], local: LocalParts): string | undefined {
  const today = hours[local.day] ?? [];
  let current =
    // As in isStoreOpen: a range past midnight covers its own day from opening on only.
    today.find((r) =>
      r.close < r.open ? local.time >= r.open : inTimeWindow(local.time, r.open, r.close),
    ) ??
    (hours[previousDay(local.day)] ?? []).find((r) => r.close < r.open && local.time < r.close);
  // Back-to-back ranges (11:00–14:00, 14:00–21:00) are one stretch of open hours.
  // Each range at most once: ranges that chain all the way round the clock must end.
  const seen = new Set<typeof current>();
  for (let next = current; next !== undefined && !seen.has(next);) {
    seen.add(next);
    current = next;
    const end = next.close;
    next = today.find((r) => r.open === end);
  }
  return current?.close;
}

/** "21:00" → "9:00 PM", "00:30" → "12:30 AM". */
function clock(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function whenText(next: StoreMoment): string {
  return next.inDays === 0
    ? 'today'
    : next.inDays === 1
      ? 'tomorrow'
      : next.inDays === 7
        ? `next ${DAY_NAMES[next.day]}`
        : DAY_NAMES[next.day];
}

const ordersWord = (kind: StoreLastOrder['kind']): string =>
  kind === 'DELIVERY' ? 'delivery orders' : 'orders';

/** What the agent reads to the caller about taking orders now. */
export function storeMessage(status: StoreStatus): string {
  if (status.open) {
    const open =
      status.closesAt === undefined ? "We're open." : `We're open until ${clock(status.closesAt)}.`;
    const until = status.ordersUntil;
    return until === undefined
      ? open
      : `${open} We take ${ordersWord(until.kind)} until ${clock(until.time)}.`;
  }
  const stopped = status.ordersStopped;
  if (stopped !== undefined) {
    const first = `We've stopped taking ${ordersWord(stopped.kind)} for tonight.`;
    if (status.opensAt !== undefined)
      return `${first} We open ${whenText(status.opensAt)} at ${clock(status.opensAt.time)}.`;
    if (status.ordersResumeAt !== undefined)
      return `${first} We take orders again ${whenText(status.ordersResumeAt)} at ${clock(status.ordersResumeAt.time)}.`;
    return status.hoursKnown ? first : `${first} Please call back tomorrow.`;
  }
  const next = status.opensAt;
  if (next === undefined) return "We're closed right now.";
  return `We're closed right now. We open ${whenText(next)} at ${clock(next.time)}.`;
}
