import { useEffect, useState } from 'react';
import type { FulfillmentType, MenuDocument } from '@cassidys/contracts';

/**
 * Last-order times (w68). The counter is never blocked (a manager may take a late order);
 * after the time the order screen says so in plain words. Display only: the hub refuses
 * online and phone-agent orders by the same menu setting, and no money is computed here.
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
  menu: Pick<MenuDocument, 'lastOrder'>;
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
  const text = pastLastOrderText(menu.lastOrder, when, timeZone, fulfillmentType);
  if (text === undefined) return null;
  return (
    <section className="pos-banner pos-banner-warning" role="status" aria-label="Last order time">
      {text}
    </section>
  );
}
