import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { HourlyHalf, HourlyHour } from '@cassidys/contracts';
import { getHourlyCsv, getHourlyReport } from '../../api/report-hourly';
import { ApiError } from '../../api/menu-admin';
import { describeError } from '../../state/useMenuEditor';
import { Panel, dollarsText, percentText } from './charts';
import { HubCsvButton } from './CsvButton';
import './summary-detail.css';

const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

const twelve = (hour: number) => (hour % 12 === 0 ? 12 : hour % 12);
/** The local hour as "11 AM", "12 PM", "12 AM". */
export const hourText = (hour: number) => `${String(twelve(hour))} ${hour < 12 ? 'AM' : 'PM'}`;
/** A half hour's clock times: "11:00–11:29" and "11:30–11:59". */
const halfText = (hour: number, second: boolean) =>
  `${String(twelve(hour))}:${second ? '30' : '00'}–${String(twelve(hour))}:${second ? '59' : '29'}`;
const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/**
 * RPT-S3 (owner, 2026-12-01): hour by hour, as SelbySoft's "Time Period" report, on the Sales
 * tab (GET /v1/reports/hourly). One block per hour with orders, in the order the hub sends them
 * (the shop's day, from the cutoff): its orders, net sales, share of net sales and its two half
 * hours; then each menu group by order type and the tickets by order type. Every figure is the
 * hub's; the screen only formats them. Shows nothing for someone the hub does not let see it,
 * or when nothing was sold (the sales report says so already).
 */
export function HourlySection({ from, to }: { from: string; to: string }) {
  const report = useQuery({
    queryKey: ['hourly-report', from, to],
    queryFn: () => getHourlyReport(from, to),
    retry: false,
  });
  if (report.isPending) return <p className="loading">Loading the hour-by-hour report…</p>;
  if (report.error !== null) {
    if (report.error instanceof ApiError && report.error.status === 403) return null;
    return (
      <div className="banner banner-error" role="alert">
        Could not load the hour-by-hour report: {describeError(report.error)}
        <button
          type="button"
          className="btn"
          onClick={() => {
            void report.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  const r = report.data;
  if (r.totals.orders === 0) return null;
  return (
    <Panel
      id="reports-hour-by-hour"
      title="Hour by hour"
      define="hourByHour"
      note="By the hour each order was sent. Each hour is split into its first and second half hour; a half hour shows its count and net sales (“4 · $135.16”). Share of group units is the hour’s part of all that group’s units on these dates."
      actions={
        <>
          <HubCsvButton
            title="Hour by hour, menu groups"
            label="Menu groups CSV"
            fileName={`hourly-groups-${r.from}-to-${r.to}.csv`}
            load={() => getHourlyCsv('groups', r.from, r.to)}
          />
          <HubCsvButton
            title="Hour by hour, tickets"
            label="Tickets CSV"
            fileName={`hourly-tickets-${r.from}-to-${r.to}.csv`}
            load={() => getHourlyCsv('tickets', r.from, r.to)}
          />
        </>
      }
    >
      {r.untimed.orders > 0 && (
        <p className="hourly-untimed muted" role="note">
          Not recorded as sent: {plural(r.untimed.orders, 'order', 'orders')},{' '}
          {dollarsText(r.untimed.netCents)}
        </p>
      )}
      <div className="hourly-hours">
        {r.hours.map((h) => (
          <Hour key={h.hour} h={h} />
        ))}
      </div>
    </Panel>
  );
}

/** A half hour's count and net in one cell ("4 · $135.16"; a dash for none), so a block fits 1024. */
function HalfCell({ half }: { half: HourlyHalf }) {
  const none = half.count === 0 && half.netCents === 0;
  return (
    <td className="num hourly-half-cell">
      {none ? '—' : `${String(half.count)} · ${dollarsText(half.netCents)}`}
    </td>
  );
}

function Hour({ h }: { h: HourlyHour }) {
  const id = useId();
  const label = hourText(h.hour);
  return (
    <section className="hourly-hour" aria-labelledby={id}>
      <h4 id={id}>{label}</h4>
      <dl className="hourly-figures" aria-label={`${label} in all`}>
        <div>
          <dt>Orders</dt>
          <dd>{h.orders}</dd>
        </div>
        <div>
          <dt>Net sales</dt>
          <dd>{dollarsText(h.netCents)}</dd>
        </div>
        <div>
          <dt>Share of net sales</dt>
          <dd>{percentText(h.shareBps)}</dd>
        </div>
        <div>
          <dt>{halfText(h.hour, false)}</dt>
          <dd>
            {plural(h.first.count, 'order', 'orders')}, {dollarsText(h.first.netCents)}
          </dd>
        </div>
        <div>
          <dt>{halfText(h.hour, true)}</dt>
          <dd>
            {plural(h.second.count, 'order', 'orders')}, {dollarsText(h.second.netCents)}
          </dd>
        </div>
      </dl>
      {h.groups.length > 0 && (
        <div className="table-scroll">
          <table className="grid-table reports-table" aria-label={`Menu groups at ${label}`}>
            <thead>
              <tr>
                <th scope="col">Menu group</th>
                <th scope="col">Order type</th>
                <th scope="col" className="num">
                  Units
                </th>
                <th scope="col" className="num">
                  Net sales
                </th>
                <th scope="col" className="num">
                  Share of group units
                </th>
                <th scope="col" className="num">
                  {halfText(h.hour, false)}
                </th>
                <th scope="col" className="num">
                  {halfText(h.hour, true)}
                </th>
              </tr>
            </thead>
            <tbody>
              {h.groups.map((g) => (
                <tr key={`${g.categoryId ?? 'other'} ${g.fulfillmentType}`}>
                  <td>{g.name}</td>
                  <td>{ORDER_TYPE[g.fulfillmentType] ?? g.fulfillmentType}</td>
                  <td className="num">{g.units}</td>
                  <td className="num">{dollarsText(g.netCents)}</td>
                  <td className="num">{percentText(g.unitShareBps)}</td>
                  <HalfCell half={g.first} />
                  <HalfCell half={g.second} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {h.tickets.length > 0 && (
        <div className="table-scroll">
          <table className="grid-table reports-table" aria-label={`Tickets at ${label}`}>
            <thead>
              <tr>
                <th scope="col">Order type</th>
                <th scope="col" className="num">
                  Orders
                </th>
                <th scope="col" className="num">
                  Net sales
                </th>
                <th scope="col" className="num">
                  Average ticket
                </th>
                <th scope="col" className="num">
                  {halfText(h.hour, false)}
                </th>
                <th scope="col" className="num">
                  {halfText(h.hour, true)}
                </th>
              </tr>
            </thead>
            <tbody>
              {h.tickets.map((t) => (
                <tr key={t.fulfillmentType}>
                  <td>{ORDER_TYPE[t.fulfillmentType] ?? t.fulfillmentType}</td>
                  <td className="num">{t.orders}</td>
                  <td className="num">{dollarsText(t.netCents)}</td>
                  <td className="num">{t.orders === 0 ? '—' : dollarsText(t.averageCents)}</td>
                  <HalfCell half={t.first} />
                  <HalfCell half={t.second} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
