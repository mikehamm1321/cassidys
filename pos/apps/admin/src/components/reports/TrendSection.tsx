import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ReportCompareMode, TrendDay, TrendReport, TrendTopping } from '@cassidys/contracts';
import { getComparedTrend } from '../../api/report-drill';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import {
  ColumnChart,
  Delta,
  HeatGrid,
  Panel,
  RankBars,
  Stat,
  comparedWithText,
  dollarsText,
  percentText,
  type RankRow,
} from './charts';
import { DrillValue, useDrill, useShowDay } from './DrillDialog';
import './trend.css';
import { CsvButton } from './CsvButton';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
/** Rows of the busy grid: Monday first. */
const WEEK_ROWS = [1, 2, 3, 4, 5, 6, 0] as const;
/** The business day starts at the 4 AM cutoff, so late-night hours sit at the end. */
const DAY_STARTS = 4;
const TOP_SHOWN = 10;

const hourLabel = (h: number) => `${String(h % 12 === 0 ? 12 : h % 12)} ${h < 12 ? 'AM' : 'PM'}`;
const ordersText = (n: number) => `${String(n)} ${n === 1 ? 'order' : 'orders'}`;
const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
const shortDay = (date: string) =>
  `${WEEKDAYS[weekdayOf(date)] ?? ''} ${String(Number(date.slice(8, 10)))}`;
const longDay = (date: string) =>
  `${WEEKDAYS[weekdayOf(date)] ?? ''} ${MONTHS[Number(date.slice(5, 7)) - 1] ?? ''} ${String(Number(date.slice(8, 10)))}`;
/** Hundredths of a time as "3.5", "2.25", "0.33". */
const timesText = (hundredths: number) =>
  (hundredths / 100).toFixed(2).replace(/\.?0+$/, '') || '0';
const averageOf = (net: number, orders: number) => (orders === 0 ? 0 : Math.round(net / orders));
/** RPT-R56: the rolling average line shows from 14 days (the hub sends it from then). */
const ROLLING_FROM_DAYS = 14;
/** A count of orders, with one decimal when it is an average of weeks (tenths). */
const ordersBefore = (d: Pick<TrendDay, 'orders' | 'ordersTenths'>) =>
  d.ordersTenths === undefined
    ? ordersText(d.orders)
    : `${(d.ordersTenths / 10).toFixed(1)} orders`;

/**
 * Wave 10: how sales moved against the same number of days just before, what sells, and
 * when the shop is busy. Shows nothing for dates without orders (the page already says so)
 * or for someone the hub does not let see it.
 */
export function TrendSection({
  from,
  to,
  part,
  compare = 'previous',
}: {
  from: string;
  to: string;
  /** The Sales tab shows the sales against the days before and when it is busy; the Menu tab what sells. */
  part: 'sales' | 'menu';
  /** RPT-R56: what the sales are compared with (the date bar's choice; the Menu tab needs none). */
  compare?: ReportCompareMode;
}) {
  const mode = part === 'sales' ? compare : 'previous';
  const trend = useQuery({
    queryKey: ['trend-report', from, to, mode],
    queryFn: () => getComparedTrend(from, to, mode),
    retry: false,
  });
  if (trend.isPending) return <p className="loading">Loading trends…</p>;
  if (trend.error !== null) {
    if (trend.error instanceof ApiError && trend.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load trends: {describeError(trend.error)}
      </div>
    );
  }
  const r = trend.data;
  if (r.totals.orders === 0) return null;
  const before = comparedWithText(r.compare, r.days.length);
  if (part === 'menu')
    return (
      <div className="rc-pair">
        <WhatSells r={r} />
        {r.toppings.length > 0 && <TopToppings toppings={r.toppings} range={r} />}
      </div>
    );
  return (
    <>
      <Headline r={r} before={before} />
      {r.days.length > 1 && <ByDay r={r} before={before} />}
      <BusyTimes r={r} />
    </>
  );
}

function Headline({ r, before }: { r: TrendReport; before: string }) {
  const now = r.totals;
  const then = r.previous.totals;
  const hadBefore = then.orders > 0;
  const foot = (value: number, previous: number, text: string) => (
    <>
      <Delta now={value} before={hadBefore ? previous : null} label={`against ${before}`} />
      <br />
      <span className="muted">
        {text} {before}
      </span>
    </>
  );
  const avg = averageOf(now.netCents, now.orders);
  // Against an average of weeks the orders are tenths: the average ticket uses them.
  const avgBefore =
    then.ordersTenths === undefined
      ? averageOf(then.netCents, then.orders)
      : averageOf(then.netCents * 10, then.ordersTenths);
  const ordersNow = then.ordersTenths === undefined ? now.orders : now.orders * 10;
  const ordersThen = then.ordersTenths ?? then.orders;
  return (
    <dl className="reports-totals" aria-label="Against the dates before">
      <Stat
        label="Net sales"
        define="netSales"
        value={dollarsText(now.netCents)}
        foot={foot(now.netCents, then.netCents, dollarsText(then.netCents))}
      />
      <Stat
        label="Orders"
        define="orders"
        value={String(now.orders)}
        foot={foot(ordersNow, ordersThen, ordersBefore(then))}
      />
      <Stat
        label="Average ticket"
        define="averageTicket"
        value={dollarsText(avg)}
        foot={foot(avg, avgBefore, hadBefore ? dollarsText(avgBefore) : 'No orders')}
      />
    </dl>
  );
}

function ByDay({ r, before }: { r: TrendReport; before: string }) {
  const rows = r.days.map((d, i) => ({ now: d, then: r.previous.days[i] }));
  const rolling =
    r.days.length >= ROLLING_FROM_DAYS && r.days.some((d) => d.rolling7NetCents !== undefined);
  const drill = useDrill();
  const showDay = useShowDay();
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const chosen = picked === undefined ? undefined : rows[picked]?.now;
  const thenText = (then: TrendDay | undefined) =>
    then === undefined
      ? ''
      : ` (${then.ordersTenths === undefined ? longDay(then.date) : capitalise(before)}: ${dollarsText(then.netCents)})`;
  return (
    <Panel
      id="trend-by-day"
      title="Sales by day"
      define="salesByDay"
      actions={
        <CsvButton report="trend" file="days" title="Sales by day" from={r.from} to={r.to} />
      }
      note={`Net sales each business day, beside the same day of ${before} in grey.${
        rolling ? ' The dark mark is the 7-day average.' : ''
      }`}
    >
      <ColumnChart
        label="Net sales by day"
        format="money"
        legend={['These dates', capitalise(before)]}
        lineLegend={rolling ? '7-day average' : undefined}
        onChoose={drill === undefined ? undefined : setPicked}
        points={rows.map(({ now, then }) => ({
          label: shortDay(now.date),
          value: now.netCents,
          before: then?.netCents,
          line: rolling ? now.rolling7NetCents : undefined,
          tip: `${longDay(now.date)} · ${ordersText(now.orders)} · ${dollarsText(now.netCents)}${thenText(then)}${
            rolling && now.rolling7NetCents !== undefined
              ? ` · 7-day average ${dollarsText(now.rolling7NetCents)}`
              : ''
          }`,
        }))}
      />
      {chosen !== undefined && drill !== undefined && (
        <div
          className="trend-picked"
          role="group"
          aria-label={`Chosen day: ${longDay(chosen.date)}`}
        >
          <span>{longDay(chosen.date)}</span>
          <button
            type="button"
            className="btn btn-small"
            disabled={chosen.orders === 0}
            onClick={() => {
              drill({
                title: `Orders on ${longDay(chosen.date)}`,
                filters: { date: chosen.date },
                day: chosen.date,
              });
            }}
          >
            Show its {ordersText(chosen.orders)}
          </button>
          {showDay !== undefined && (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                showDay(chosen.date);
              }}
            >
              Show this day
            </button>
          )}
        </div>
      )}
      <details className="trend-details">
        <summary>Show the numbers</summary>
        <div className="table-scroll">
          <table className="grid-table reports-table">
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col" className="num">
                  Orders
                </th>
                <th scope="col" className="num">
                  Net sales
                </th>
                <th scope="col" className="num">
                  Refunds
                </th>
                <th scope="col" className="num">
                  Net after refunds
                </th>
                {rolling && (
                  <th scope="col" className="num">
                    7-day average
                  </th>
                )}
                <th scope="col">Day before</th>
                <th scope="col" className="num">
                  Net sales before
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ now, then }) => (
                <tr key={now.date}>
                  <td>{longDay(now.date)}</td>
                  <td className="num">
                    <DrillValue
                      title={`Orders on ${longDay(now.date)}`}
                      filters={{ date: now.date }}
                      day={now.date}
                      empty={now.orders === 0}
                    >
                      {now.orders}
                    </DrillValue>
                  </td>
                  <td className="num">{dollarsText(now.netCents)}</td>
                  <td className="num">
                    {(now.refundCents ?? 0) === 0 ? '—' : dollarsText(now.refundCents ?? 0)}
                  </td>
                  <td className="num">{dollarsText(now.netAfterRefundsCents ?? now.netCents)}</td>
                  {rolling && (
                    <td className="num">
                      {now.rolling7NetCents === undefined ? '—' : dollarsText(now.rolling7NetCents)}
                    </td>
                  )}
                  <td>
                    {then === undefined
                      ? '—'
                      : then.ordersTenths === undefined
                        ? longDay(then.date)
                        : capitalise(before)}
                  </td>
                  <td className="num">{then === undefined ? '—' : dollarsText(then.netCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Panel>
  );
}

function WhatSells({ r }: { r: TrendReport }) {
  const categories: RankRow[] = r.categories.map((c) => ({
    key: c.categoryId ?? 'other',
    label: c.name,
    value: Math.max(0, c.netCents),
    text: dollarsText(c.netCents),
    detail: `${percentText(c.shareBps)} · ${String(c.quantity)} sold`,
  }));
  const sizes: RankRow[] = r.sizes.map((s) => ({
    key: s.name,
    label: s.name,
    value: Math.max(0, s.netCents),
    text: dollarsText(s.netCents),
    detail: `${percentText(s.shareBps)} · ${String(s.quantity)} sold`,
  }));
  return (
    <Panel
      id="trend-what-sells"
      title="What sells"
      define="whatSells"
      actions={
        <>
          <CsvButton
            report="trend"
            file="categories"
            title="Sales by menu category"
            from={r.from}
            to={r.to}
          />
          <CsvButton report="trend" file="sizes" title="Pizzas by size" from={r.from} to={r.to} />
        </>
      }
      note="Net sales by menu category, after discounts, then pizzas by size."
    >
      <RankBars rows={categories} label="Net sales by category" />
      {sizes.length > 0 && (
        <>
          <h4 className="trend-sub">Pizzas by size</h4>
          <RankBars rows={sizes} label="Pizza net sales by size" />
        </>
      )}
    </Panel>
  );
}

function TopToppings({
  toppings,
  range,
}: {
  toppings: readonly TrendTopping[];
  range: { from: string; to: string };
}) {
  const rows: RankRow[] = toppings.map((t) => ({
    key: t.modifierId,
    label: t.name,
    value: t.timesHundredths,
    text: `${timesText(t.timesHundredths)}×`,
    detail: t.chargedCents > 0 ? `${dollarsText(t.chargedCents)} charged` : undefined,
  }));
  return (
    <Panel
      id="trend-toppings"
      title="Top toppings"
      define="topToppings"
      actions={
        <CsvButton
          report="trend"
          file="toppings"
          title="Top toppings"
          from={range.from}
          to={range.to}
        />
      }
      note="Times each topping went on a pizza (not crust, sauce or cheese choices). A half counts as half; a specialty's own toppings count too."
    >
      <RankBars rows={rows.slice(0, TOP_SHOWN)} label="Most ordered toppings" />
      {rows.length > TOP_SHOWN && (
        <details className="trend-details">
          <summary>Show all {rows.length}</summary>
          <RankBars rows={rows} label="All top toppings" />
        </details>
      )}
    </Panel>
  );
}

function BusyTimes({ r }: { r: TrendReport }) {
  const cells = new Map(r.busy.map((b) => [`${String(b.weekday)}-${String(b.hour)}`, b]));
  const order = (h: number) => (h - DAY_STARTS + 24) % 24;
  const used = r.busy.map((b) => order(b.hour));
  const first = Math.min(...used);
  const last = Math.max(...used);
  const hours = Array.from({ length: last - first + 1 }, (_, i) => (first + i + DAY_STARTS) % 24);
  return (
    <Panel
      id="trend-busy"
      title="Busy times"
      define="busyTimes"
      actions={<CsvButton report="trend" file="busy" title="Busy times" from={r.from} to={r.to} />}
      note="Orders by the day and hour they were sent. Darker is busier."
    >
      <HeatGrid
        caption="Orders by weekday and hour"
        columns={hours.map(hourLabel)}
        rows={WEEK_ROWS.map((day) => ({
          label: WEEKDAYS[day],
          cells: hours.map((hour) => {
            const c = cells.get(`${String(day)}-${String(hour)}`);
            const at = `${WEEKDAYS[day]} ${hourLabel(hour)}`;
            return c === undefined
              ? { value: 0, tip: `${at} · no orders` }
              : {
                  value: c.orders,
                  tip: `${at} · ${ordersText(c.orders)} · ${dollarsText(c.netCents)}`,
                };
          }),
        }))}
      />
    </Panel>
  );
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
