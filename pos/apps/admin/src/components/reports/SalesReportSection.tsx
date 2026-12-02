import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SalesReport, SalesReportSection as SalesCsvSection } from '@cassidys/contracts';
import {
  getJournalCsv,
  getProfitPlusCsv,
  getSalesCsv,
  getSalesReport,
  saveCsv,
} from '../../api/reports';
import { describeError } from '../../state/useMenuEditor';
import { dollars } from '../../model/money';
import { InfoTip, tipEnd, useTipNav } from './charts';
import type { DefinitionKey } from './definitions';
import { DrillValue } from './DrillDialog';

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

/** Which of the sales report's sections a Reports tab shows. */
export type SalesReportPart = 'sales' | 'menu' | 'money';

/**
 * M9-T07b: the sales report (GET /v1/reports/sales). The Sales tab shows sales by hour and
 * by channel, the Menu tab the product mix, and the Money & exports tab the discounts and the
 * downloads for ProfitPlus and the bookkeeper. Each tab asks for it itself (the answer is
 * shared when two parts of one tab want it). Definitions: docs/specifications/REPORTS.md.
 */
export function SalesReportSection({
  from,
  to,
  part,
}: {
  from: string;
  to: string;
  part: SalesReportPart;
}) {
  const report = useQuery({
    queryKey: ['sales-report', from, to],
    queryFn: () => getSalesReport(from, to),
    retry: false,
  });
  if (report.isPending) return <p className="loading">Loading the report…</p>;
  if (report.error !== null)
    return (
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
    );
  const r = report.data;
  // The headline figures are the business summary's, from the hub (SummarySection); they are
  // not repeated here, and no average is worked out on this screen.
  if (r.totals.orders === 0)
    return (
      <p className="reports-empty" role="status">
        No sent orders on these dates.
      </p>
    );
  if (part === 'menu') return <ProductMix r={r} />;
  if (part === 'sales') return <SalesBy r={r} />;
  return <MoneyAndExports r={r} />;
}

function ProductMix({ r }: { r: SalesReport }) {
  return (
    <Section title="Product mix" section="product-mix" define="productMix" r={r}>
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
  );
}

function SalesBy({ r }: { r: SalesReport }) {
  return (
    <>
      <Section title="Sales by hour" section="hourly" define="salesByHour" r={r} scroll={false}>
        <HourlyChart r={r} />
      </Section>

      <Section title="Channels" section="channels" define="channels" r={r}>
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
            {r.channels.map((c) => {
              // RPT-R56: the orders behind the row (channel and order type together).
              const title = `${CHANNEL[c.channel] ?? c.channel} ${(
                ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType
              ).toLowerCase()} orders`;
              const filters = { channel: c.channel, type: c.fulfillmentType };
              return (
                <tr key={`${c.channel} ${c.fulfillmentType}`}>
                  <td>{CHANNEL[c.channel] ?? c.channel}</td>
                  <td>{ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType}</td>
                  <td className="num">
                    <DrillValue title={title} filters={filters} empty={c.orders === 0}>
                      {c.orders}
                    </DrillValue>
                  </td>
                  <td className="num">
                    <DrillValue title={title} filters={filters} empty={c.orders === 0}>
                      {dollars(c.netCents)}
                    </DrillValue>
                  </td>
                  <td className="num">{dollars(c.averageCents)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Section>
    </>
  );
}

function MoneyAndExports({ r }: { r: SalesReport }) {
  return (
    <>
      <Section title="Discounts" section="discounts" define="discountsTable" r={r}>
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
        define="profitPlus"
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
        define="journal"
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
  define,
  button,
  fileName,
  load,
  children,
}: {
  id: string;
  title: string;
  define: DefinitionKey;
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
        <InfoTip term={title} define={define} />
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

/** A report section with its CSV download. */
function Section({
  title,
  section,
  define,
  r,
  scroll = true,
  children,
}: {
  title: string;
  section: SalesCsvSection;
  define: DefinitionKey;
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
        <InfoTip term={title} define={define} />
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
 * hover, tap or the arrow keys (title) and the same numbers in the table under it. Only open
 * hours show: the first through the last hour with an order.
 */
function HourlyChart({ r }: { r: SalesReport }) {
  const busy = r.hourly.filter((h) => h.orders > 0);
  const first = busy[0]?.hour ?? 0;
  const last = busy.at(-1)?.hour ?? 23;
  const hours = r.hourly.filter((h) => h.hour >= first && h.hour <= last);
  const max = Math.max(1, ...hours.map((h) => h.netCents));
  const nav = useTipNav(hours.length);
  const shown = nav.active === undefined ? undefined : hours[nav.active];
  const tipOf = (h: (typeof hours)[number]) =>
    `${hourLabel(h.hour)} · ${String(h.orders)} ${h.orders === 1 ? 'order' : 'orders'} · ${dollars(h.netCents)}`;
  return (
    <>
      <div
        className="reports-bars"
        role="group"
        aria-label="Net sales by hour. The same numbers are in the table. Arrow keys step through the hours."
        {...nav.group}
      >
        {hours.map((h, i) => (
          <div
            key={h.hour}
            className={`reports-bar${tipEnd(i, hours.length) ? ' rc-tip-end' : ''}`}
            data-tip={tipOf(h)}
            aria-hidden="true"
            {...nav.mark(i)}
          >
            <span
              className="reports-bar-fill"
              style={{ height: `${String(Math.round((h.netCents / max) * 100))}%` }}
            />
            <span className="reports-bar-label">{hourLabel(h.hour)}</span>
          </div>
        ))}
      </div>
      <span className="rc-sr" aria-live="polite">
        {shown === undefined ? '' : tipOf(shown)}
      </span>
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
                {/* RPT-R56: the orders sent in that hour. */}
                <td className="num">
                  <DrillValue
                    title={`Orders sent at ${hourLabel(h.hour)}`}
                    filters={{ hour: h.hour }}
                    empty={h.orders === 0}
                  >
                    {h.orders}
                  </DrillValue>
                </td>
                <td className="num">
                  <DrillValue
                    title={`Orders sent at ${hourLabel(h.hour)}`}
                    filters={{ hour: h.hour }}
                    empty={h.orders === 0}
                  >
                    {dollars(h.netCents)}
                  </DrillValue>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
