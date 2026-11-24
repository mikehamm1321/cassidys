import { useEffect, useState } from 'react';
import type { FulfillmentType, MenuDocument } from '@cassidys/contracts';

/**
 * Opening hours (Q-27) and last-order times (w68). The counter is never blocked (a manager
 * may take a late order, or key one in before opening); outside the hours, or after the
 * last-order time, the order screen says so in plain words. Display only: the hub refuses
 * online and phone-agent orders by the same menu settings, and no money is computed here.
 */

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
/** Before this local time an order belongs to the night before (the 04:00 business day). */
const CUT_OFF = '04:00';

function localDayAndTime(at: Date, timeZone: string): { day: number; time: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { day: Math.max(day, 0), time: `${get('hour')}:${get('minute')}` };
}

/** "21:00" → "9:00 pm". */
function clockText(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return `${String(h % 12 === 0 ? 12 : h % 12)}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * The sentence for the banner when the shop is closed at `at`, else undefined. Same rule as
 * the hub's (`isStoreOpen`): open from the opening time until the closing time, not at it; a
 * range that closes before it opens runs past midnight and covers the small hours of the
 * next day; no hours at all means no limit.
 */
export function outsideHoursText(
  hours: MenuDocument['hours'] | undefined,
  at: Date,
  timeZone: string,
): string | undefined {
  if (hours === undefined || Object.keys(hours).length === 0) return undefined;
  const { day, time } = localDayAndTime(at, timeZone);
  const today = hours[DAYS[day] ?? 'SUN'] ?? [];
  const openToday = today.some((r) =>
    r.close < r.open ? time >= r.open : time >= r.open && time < r.close,
  );
  const lastNight = hours[DAYS[(day + 6) % 7] ?? 'SUN'] ?? [];
  if (openToday || lastNight.some((r) => r.close < r.open && time < r.close)) return undefined;
  const name = DAY_NAMES[day] ?? 'today';
  if (today.length === 0) return `Outside opening hours: closed on ${name}`;
  return `Outside opening hours: ${name} ${today
    .map((r) => `${clockText(r.open)} to ${clockText(r.close)}`)
    .join(' and ')}`;
}

/**
 * The sentence for the banner when `at` is past the last-order time for this order type, else
 * undefined. Same rule as the hub's: until the time, not at it; before 04:00 is the night before.
 */
export function pastLastOrderText(
  lastOrder: MenuDocument['lastOrder'] | undefined,
  at: Date,
  timeZone: string,
  fulfillmentType: FulfillmentType,
): string | undefined {
  if (lastOrder === undefined) return undefined;
  const { day, time } = localDayAndTime(at, timeZone);
  const night = time < CUT_OFF ? (day + 6) % 7 : day;
  const entry = lastOrder[DAYS[night] ?? 'SUN'];
  if (entry === undefined) return undefined;
  const useDelivery =
    fulfillmentType === 'DELIVERY' &&
    entry.delivery !== undefined &&
    entry.delivery < entry.allOrders;
  const limit = useDelivery && entry.delivery !== undefined ? entry.delivery : entry.allOrders;
  const rank = (t: string): string => (t < CUT_OFF ? `1${t}` : `0${t}`);
  if (rank(time) < rank(limit)) return undefined;
  return `Past last ${useDelivery ? 'delivery ' : ''}order time, ${clockText(limit)}`;
}

export function LastOrderBanner({
  menu,
  fulfillmentType,
  scheduledAt,
  timeZone = 'America/Los_Angeles',
  now,
}: {
  menu: Pick<MenuDocument, 'lastOrder'> & Partial<Pick<MenuDocument, 'hours'>>;
  fulfillmentType: FulfillmentType;
  /** An order for later is judged at its own time. */
  scheduledAt?: string | undefined;
  timeZone?: string;
  /** Tests give the moment; the screen uses the clock and checks again every 30 seconds. */
  now?: Date;
}) {
  const [tick, setTick] = useState(() => new Date());
  useEffect(() => {
    if (now !== undefined) return undefined;
    const timer = setInterval(() => {
      setTick(new Date());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [now]);
  const when = scheduledAt === undefined ? (now ?? tick) : new Date(scheduledAt);
  // One banner: closed is the larger fact, and after closing both would be true.
  const closed = outsideHoursText(menu.hours, when, timeZone);
  const text = closed ?? pastLastOrderText(menu.lastOrder, when, timeZone, fulfillmentType);
  if (text === undefined) return null;
  return (
    <section
      className="pos-banner pos-banner-warning"
      role="status"
      aria-label={closed === undefined ? 'Last order time' : 'Opening hours'}
    >
      {text}
    </section>
  );
}
