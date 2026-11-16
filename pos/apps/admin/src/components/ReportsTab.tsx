import { JumpNav } from './reports/JumpNav';
import { SummarySection } from './reports/SummarySection';
import { TrendSection } from './reports/TrendSection';
import { OperationsSection } from './reports/OperationsSection';
import { ServiceSection } from './reports/ServiceSection';
import { DeliverySection } from './reports/DeliverySection';
import { CustomerInsightsSection } from './reports/CustomerInsightsSection';
import { tipEnd } from './reports/charts';
import { useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SalesReport, SalesReportSection } from '@cassidys/contracts';
import {
  addDays,
  businessDate,
  getJournalCsv,
  getProfitPlusCsv,
  getSalesCsv,
  getSalesReport,
  saveCsv,
  useShopTime,
} from '../api/reports';
import { formatCutoff, formatShopDayTime, getShopTime } from '../model/shop-time';
import { PrintHeading } from './reports/PrintHeading';
import { getLaborReport } from '../api/labor';
import { describeError } from '../state/useMenuEditor';
import { dollars } from '../model/money';

const CHANNEL: Record<string, string> = {
  COUNTER: 'Counter',
  PHONE: 'Phone',
  AI_PHONE: 'AI phone',
  WEB: 'Web',
  MARKETPLACE: 'Marketplace',
};
const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};
const DISCOUNT_KIND: Record<string, string> = {
  COUPON: 'Coupon',
  AUTOMATIC_DEAL: 'Deal',
  COMBO: 'Combo',
  MANUAL: 'Manual',
  PRICE_RULE: 'Price rule',
};

const percent = (bps: number) => `${(bps / 100).toFixed(1)}%`;
const hourLabel = (h: number) => {
  const am = h < 12;
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${String(twelve)} ${am ? 'AM' : 'PM'}`;
};

/**
 * M9-T07b: the owner's sales reports. Pick business dates (quick ranges or two dates),
 * read the totals and the four sections, download any section as CSV. Definitions:
 * docs/specifications/REPORTS.md.
 */
export function ReportsTab({
  now = () => new Date(),
  showLabor = false,
  showCustomers = false,
}: {
  now?: () => Date;
  /** Labor dollars are the owner's (PAY_RATES_MANAGE, Q-45). */
  showLabor?: boolean;
  /** Customer names in a report need the right to see customers (CUSTOMER_VIEW). */
  showCustomers?: boolean;
}) {
  // The shop's business day from the hub's zone and cutoff, the same day Daily close opens on.
  const shop = useShopTime();
  const today = businessDate(now(), shop);
  // Until someone picks dates, the range follows today (it can move once the hub answers).
  const [picked, setPicked] = useState<{ from: string; to: string } | undefined>(undefined);
  const from = picked?.from ?? today;
  const to = picked?.to ?? today;
  const setFrom = (value: string) => {
    setPicked({ from: value, to });
  };
  const setTo = (value: string) => {
    setPicked({ from, to: value });
  };
  const valid = from !== '' && to !== '' && from <= to;
  const pageRef = useRef<HTMLElement>(null);
  const report = useQuery({
    queryKey: ['sales-report', from, to],
    queryFn: () => getSalesReport(from, to),
    enabled: valid,
    retry: false,
  });
  const presets: { label: string; from: string; to: string }[] = [
    { label: 'Today', from: today, to: today },
    { label: 'Yesterday', from: addDays(today, -1), to: addDays(today, -1) },
    { label: 'Last 7 days', from: addDays(today, -6), to: today },
    { label: 'This month', from: `${today.slice(0, 8)}01`, to: today },
  ];

  return (
    <section ref={pageRef} className="reports" aria-labelledby="reports-title">
      <div className="reports-head">
        <h2 id="reports-title">Sales reports</h2>
        <p className="muted">
          Sent orders by business date (the day runs to {formatCutoff(shop.businessDayCutoff)}),
          cancelled orders left out. Net is after discounts, before tax.
        </p>
      </div>
      <PrintHeading
        report="Sales reports"
        period={from === to ? from : `${from} to ${to}`}
        shop={shop}
        now={now}
      />
      <div className="reports-range" role="group" aria-label="Dates">
        {presets.map((p) => (
          <button
            key={p.label}
            type="button"
            className={`btn${p.from === from && p.to === to ? ' btn-selected' : ''}`}
            aria-pressed={p.from === from && p.to === to}
            onClick={() => {
              setPicked({ from: p.from, to: p.to });
            }}
          >
            {p.label}
          </button>
        ))}
        {/* The two dates wrap together, never one on each row. */}
        <div className="reports-dates">
          <label className="reports-date">
            From
            <input
              type="date"
              value={from}
              max={to}
              onChange={(e) => {
                setFrom(e.target.value);
              }}
            />
          </label>
          <label className="reports-date">
            To
            <input
              type="date"
              value={to}
              min={from}
              onChange={(e) => {
                setTo(e.target.value);
              }}
            />
          </label>
        </div>
      </div>

      {!valid && (
        <div className="banner banner-error" role="alert">
          The start date must be on or before the end date.
        </div>
      )}
      {valid && report.isPending && <p className="loading">Loading the report…</p>}
      {report.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the report: {describeError(report.error)}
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
      )}
      {valid && <JumpNav within={pageRef} />}
      {/* Wave 10: each of these asks the hub for its own report and shows nothing while
          its numbers are empty or the person may not see them. */}
      {/* Wave 16: the business summary comes first. */}
      {valid && <SummarySection from={from} to={to} />}
      {valid && <TrendSection from={from} to={to} />}
      {valid && report.data !== undefined && <ReportBody r={report.data} />}
      {valid && <OperationsSection from={from} to={to} />}
      {valid && <ServiceSection from={from} to={to} />}
      {valid && <DeliverySection from={from} to={to} />}
      {valid && showCustomers && <CustomerInsightsSection from={from} to={to} />}
      {valid && showLabor && <LaborSection from={from} to={to} />}
    </section>
  );
}

function ReportBody({ r }: { r: SalesReport }) {
  // The headline figures are the business summary's, from the hub (SummarySection); they are
  // not repeated here, and no average is worked out on this screen.
  if (r.totals.orders === 0)
    return (
      <p className="reports-empty" role="status">
        No sent orders on these dates.
      </p>
    );
  return (
    <>
      <Section title="Product mix" section="product-mix" r={r}>
        <table className="grid-table reports-table">
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Size</th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col" className="num">
                Gross
              </th>
              <th scope="col" className="num">
                Discounts
              </th>
              <th scope="col" className="num">
                Net
              </th>
              <th scope="col" className="num">
                Share
              </th>
            </tr>
          </thead>
          <tbody>
            {r.productMix.map((p) => (
              <tr key={`${p.itemId} ${p.variantId} ${p.itemName}`}>
                <td>{p.itemName}</td>
                <td>{p.variantName}</td>
                <td className="num">{p.quantity}</td>
                <td className="num">{dollars(p.grossCents)}</td>
                <td className="num">{p.discountCents === 0 ? '—' : dollars(p.discountCents)}</td>
                <td className="num">{dollars(p.netCents)}</td>
                <td className="num reports-share">
                  {/* The share as a bar behind the figure: the table reads as a ranking. */}
                  <span
                    className="reports-share-bar"
                    aria-hidden="true"
                    style={{ width: `${String(Math.min(100, p.shareBps / 100))}%` }}
                  />
                  <span className="reports-share-value">{percent(p.shareBps)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Sales by hour" section="hourly" r={r} scroll={false}>
        <HourlyChart r={r} />
      </Section>

      <Section title="Channels" section="channels" r={r}>
        <table className="grid-table reports-table">
          <thead>
            <tr>
              <th scope="col">Channel</th>
              <th scope="col">Order type</th>
              <th scope="col" className="num">
                Orders
              </th>
              <th scope="col" className="num">
                Net
              </th>
              <th scope="col" className="num">
                Average ticket
              </th>
            </tr>
          </thead>
          <tbody>
            {r.channels.map((c) => (
              <tr key={`${c.channel} ${c.fulfillmentType}`}>
                <td>{CHANNEL[c.channel] ?? c.channel}</td>
                <td>{ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType}</td>
                <td className="num">{c.orders}</td>
                <td className="num">{dollars(c.netCents)}</td>
                <td className="num">{dollars(c.averageCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Discounts" section="discounts" r={r}>
        {r.discounts.length === 0 ? (
          <p className="muted">No discounts on these dates.</p>
        ) : (
          <table className="grid-table reports-table">
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">Discount</th>
                <th scope="col" className="num">
                  Times used
                </th>
                <th scope="col" className="num">
                  Orders
                </th>
                <th scope="col" className="num">
                  Given
                </th>
              </tr>
            </thead>
            <tbody>
              {r.discounts.map((d) => (
                <tr key={`${d.kind} ${d.label}`}>
                  <td>{DISCOUNT_KIND[d.kind] ?? d.kind}</td>
                  <td>{d.label}</td>
                  <td className="num">{d.uses}</td>
                  <td className="num">{d.orders}</td>
                  <td className="num">{dollars(d.cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {/* M9-T06 (Q-13): ProfitPlus keeps the recipes and inventory. */}
      <ExportDownload
        id="reports-profitplus"
        title="For ProfitPlus"
        button="Download for ProfitPlus"
        fileName={`profitplus-sales-${r.from}-to-${r.to}.csv`}
        load={() => getProfitPlusCsv(r.from, r.to)}
      >
        What sold each day by item and size, with every topping and choice: a half-and-half counts
        as half of each pizza, and a half topping as 0.5. ProfitPlus applies its recipes to work out
        what was used.
      </ExportDownload>

      {/* M9-T10 (Q-21): the daily journal for the bookkeeper. */}
      <ExportDownload
        id="reports-journal"
        title="For your bookkeeper"
        button="Download sales journal"
        fileName={`sales-journal-${r.from}-to-${r.to}.csv`}
        load={() => getJournalCsv(r.from, r.to)}
      >
        One balanced journal entry per day for QuickBooks Online: sales by tax category, discounts,
        fees and sales tax against card and cash payments, card tips owed to staff and what is still
        unpaid. Each day records what changed that day (a later payment or cancellation goes on its
        own day), so a day already imported never changes; a day is ready at 4:15 AM the next
        morning. Money taken on a cancelled order is kept apart for a refund or review. Account
        names are placeholders until your bookkeeper names theirs.
      </ExportDownload>
    </>
  );
}

/** A file to hand to another system, with its own button and error. */
function ExportDownload({
  id,
  title,
  button,
  fileName,
  load,
  children,
}: {
  id: string;
  title: string;
  button: string;
  fileName: string;
  load: () => Promise<string>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <section className="reports-section" aria-labelledby={id}>
      <div className="reports-section-head">
        <h3 id={id}>{title}</h3>
        <button
          type="button"
          className="btn btn-small"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(undefined);
            load()
              .then((text) => {
                saveCsv(text, fileName);
              })
              .catch((cause: unknown) => {
                setError(describeError(cause));
              })
              .finally(() => {
                setBusy(false);
              });
          }}
        >
          {busy ? 'Preparing…' : button}
        </button>
      </div>
      <p className="muted">{children}</p>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not download: {error}
        </div>
      )}
    </section>
  );
}

const hoursText = (minutes: number) =>
  `${String(Math.floor(minutes / 60))}:${String(minutes % 60).padStart(2, '0')}`;
const percentText = (bps: number | null) => (bps === null ? '—' : `${(bps / 100).toFixed(1)}%`);
const clockText = (iso: string) => formatShopDayTime(iso, getShopTime().timeZone);

/**
 * M9-T09: labor % by business day: time-clock hours at each person's rate (overtime 1.5×,
 * double time 2×) against net sales. Daily totals only; rates are on the owner's Pay rates
 * tab. Hours by someone with no rate are named, never quietly costed at nothing.
 */
function LaborSection({ from, to }: { from: string; to: string }) {
  const labor = useQuery({
    queryKey: ['labor-report', from, to],
    queryFn: () => getLaborReport(from, to),
    retry: false,
  });
  return (
    <section className="reports-section" aria-labelledby="reports-labor">
      <div className="reports-section-head">
        <h3 id="reports-labor">Labor</h3>
      </div>
      {labor.isPending && <p className="loading">Loading labor…</p>}
      {labor.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load labor: {describeError(labor.error)}
        </div>
      )}
      {labor.data !== undefined && (
        <>
          {labor.data.totals.missingRates.length > 0 && (
            <div className="banner banner-info" role="status">
              No pay rate for {labor.data.totals.missingRates.join(', ')}: their{' '}
              {hoursText(labor.data.totals.unpricedMinutes)} hours are not in the labor cost (days
              marked *). Set rates on the Pay rates tab.
            </div>
          )}
          {labor.data.openShifts.length > 0 && (
            <div className="banner banner-info" role="status" aria-label="Still clocked in">
              Still clocked in:{' '}
              {labor.data.openShifts.map((s) => `${s.name} since ${clockText(s.since)}`).join(', ')}
              . Their time is counted up to now; fix a forgotten clock-out on the Time clock tab.
            </div>
          )}
          <div className="table-scroll">
            <table className="grid-table reports-table">
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col" className="num">
                    Hours
                  </th>
                  <th scope="col" className="num">
                    Labor
                  </th>
                  <th scope="col" className="num">
                    Net sales
                  </th>
                  <th scope="col" className="num">
                    Labor %
                  </th>
                </tr>
              </thead>
              <tbody>
                {labor.data.days.map((d) => (
                  <tr key={d.date}>
                    <td>{d.date}</td>
                    <td className="num">{hoursText(d.workedMinutes)}</td>
                    <td className="num">
                      {dollars(d.laborCents)}
                      {d.unpricedMinutes > 0 && (
                        <span title={`${hoursText(d.unpricedMinutes)} hours with no pay rate`}>
                          {' '}
                          *
                        </span>
                      )}
                    </td>
                    <td className="num">{dollars(d.netSalesCents)}</td>
                    <td className="num">{percentText(d.laborBps)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td className="num">{hoursText(labor.data.totals.workedMinutes)}</td>
                  <td className="num">{dollars(labor.data.totals.laborCents)}</td>
                  <td className="num">{dollars(labor.data.totals.netSalesCents)}</td>
                  <td className="num">{percentText(labor.data.totals.laborBps)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="muted">{labor.data.excludes}</p>
        </>
      )}
    </section>
  );
}

/** A report section with its CSV download. */
function Section({
  title,
  section,
  r,
  scroll = true,
  children,
}: {
  title: string;
  section: SalesReportSection;
  r: SalesReport;
  /** Wrap the content in the table's scroll box (a chart brings its own). */
  scroll?: boolean;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const id = `reports-${section}`;
  return (
    <section className="reports-section" aria-labelledby={id}>
      <div className="reports-section-head">
        <h3 id={id}>{title}</h3>
        <button
          type="button"
          className="btn btn-small btn-csv"
          disabled={busy}
          aria-label={`Download ${title} as CSV`}
          onClick={() => {
            setBusy(true);
            setError(undefined);
            getSalesCsv(section, r.from, r.to)
              .then((text) => {
                saveCsv(text, `${section}-${r.from}-to-${r.to}.csv`);
              })
              .catch((cause: unknown) => {
                setError(describeError(cause));
              })
              .finally(() => {
                setBusy(false);
              });
          }}
        >
          {busy ? 'Preparing…' : 'Download CSV'}
        </button>
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          Could not download: {error}
        </div>
      )}
      {scroll ? <div className="table-scroll">{children}</div> : children}
    </section>
  );
}

/**
 * Net sales by the hour orders were sent: one series in the accent colour, a value on
 * hover (title) and the same numbers in the table under it. Only open hours show: the
 * first through the last hour with an order.
 */
function HourlyChart({ r }: { r: SalesReport }) {
  const busy = r.hourly.filter((h) => h.orders > 0);
  const first = busy[0]?.hour ?? 0;
  const last = busy.at(-1)?.hour ?? 23;
  const hours = r.hourly.filter((h) => h.hour >= first && h.hour <= last);
  const max = Math.max(1, ...hours.map((h) => h.netCents));
  return (
    <>
      <div className="reports-bars" aria-hidden="true">
        {hours.map((h, i) => (
          <div
            key={h.hour}
            className={`reports-bar${tipEnd(i, hours.length) ? ' rc-tip-end' : ''}`}
            data-tip={`${hourLabel(h.hour)} · ${String(h.orders)} ${h.orders === 1 ? 'order' : 'orders'} · ${dollars(h.netCents)}`}
          >
            <span
              className="reports-bar-fill"
              style={{ height: `${String(Math.round((h.netCents / max) * 100))}%` }}
            />
            <span className="reports-bar-label">{hourLabel(h.hour)}</span>
          </div>
        ))}
      </div>
      <div className="table-scroll">
        <table className="grid-table reports-table">
          <thead>
            <tr>
              <th scope="col">Hour</th>
              <th scope="col" className="num">
                Orders
              </th>
              <th scope="col" className="num">
                Net
              </th>
            </tr>
          </thead>
          <tbody>
            {hours.map((h) => (
              <tr key={h.hour}>
                <td>{hourLabel(h.hour)}</td>
                <td className="num">{h.orders}</td>
                <td className="num">{dollars(h.netCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
