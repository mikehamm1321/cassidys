import { JumpNav } from './reports/JumpNav';
import { SummarySection } from './reports/SummarySection';
import { TrendSection } from './reports/TrendSection';
import { OperationsSection } from './reports/OperationsSection';
import { ServiceSection } from './reports/ServiceSection';
import { DeliverySection } from './reports/DeliverySection';
import { CustomerInsightsSection } from './reports/CustomerInsightsSection';
import { LaborSection } from './reports/LaborSection';
import { ExceptionsSection } from './reports/ExceptionsSection';
import { SalesReportSection } from './reports/SalesReportSection';
import { OverviewNeedsALook } from './reports/OverviewNeedsALook';
import { UsageSection } from './reports/UsageSection';
import { HourlySection } from './reports/HourlySection';
import { TillSection } from './reports/TillSection';
import { describeRange, presetsFor } from './reports/dates';
import { tabsFor, useReportsLocation, type ReportTabKey } from './reports/tabs';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import type { ReportCompareMode } from '@cassidys/contracts';
import { DrillHost } from './reports/DrillDialog';
import { InfoTip } from './reports/charts';
import { useIsFetching, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
import { businessDate, useShopTime } from '../api/reports';
import { formatCutoff, formatShopTime } from '../model/shop-time';
import { PrintHeading } from './reports/PrintHeading';

/** The first part of each report's query key; the next two are the dates (from, to). */
const REPORT_QUERIES = new Set([
  'sales-report',
  'summary-report',
  'trend-report',
  'operations-report',
  'service-report',
  'delivery-report',
  'customers-report',
  'labor-report',
  'labor-hourly-report',
  'labor-schedule-report',
  'labor-overtime-report',
  'time-edits-report',
  'exceptions-report',
  'overview-report',
  'usage-report',
  // RPT-S3/S4 (2026-12-01): hour by hour (Sales tab) and the till (Money & exports tab).
  'hourly-report',
  'till-report',
]);

/** RPT-R56 (G8): the date bar's "Compare with" choices, in the order they show. */
export const COMPARE_CHOICES: readonly { mode: ReportCompareMode; label: string }[] = [
  { mode: 'previous', label: 'Days before' },
  { mode: 'weekday4', label: 'Same weekdays, last 4 weeks' },
  { mode: 'lastYear', label: 'Last year' },
];

function readCompare(): ReportCompareMode {
  const value = new URLSearchParams(window.location.search).get('compare');
  return COMPARE_CHOICES.find((c) => c.mode === value)?.mode ?? 'previous';
}

/**
 * The comparison in the address bar (`&compare=weekday4`), beside the tab and dates; the days
 * before (the default) leaves it out. A choice is a step in the browser's history, as a
 * quick range is, and Back returns to the one before.
 */
function useCompare(): [ReportCompareMode, (mode: ReportCompareMode) => void] {
  const [mode, setMode] = useState(readCompare);
  useEffect(() => {
    const onPop = () => {
      setMode(readCompare());
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const choose = useCallback((next: ReportCompareMode) => {
    const q = new URLSearchParams(window.location.search);
    if (next === 'previous') q.delete('compare');
    else q.set('compare', next);
    const query = q.toString();
    window.history.pushState(
      null,
      '',
      `${window.location.pathname}${query === '' ? '' : `?${query}`}${window.location.hash}`,
    );
    setMode(next);
  }, []);
  return [mode, choose];
}

const isReportQuery = (query: Query, from: string, to: string) =>
  REPORT_QUERIES.has(String(query.queryKey[0])) &&
  query.queryKey[1] === from &&
  query.queryKey[2] === to;

/** When the newest report on screen (one with a reader) arrived; 0 before any has. */
function arrivedAt(client: QueryClient, from: string, to: string): number {
  return client
    .getQueryCache()
    .findAll({ predicate: (q) => isReportQuery(q, from, to) && q.getObserversCount() > 0 })
    .reduce((latest, q) => Math.max(latest, q.state.dataUpdatedAt), 0);
}

/**
 * M9-T07b: the owner's sales reports. One shared date bar (quick ranges or any two dates,
 * when the numbers arrived, Refresh and Print) over a row of tabs; each tab asks the hub only
 * for its own reports. The tab and the dates are in the address (`?tab=&from=&to=`), so Back
 * and a bookmark work. Definitions: docs/specifications/REPORTS.md.
 */
export function ReportsTab({
  now = () => new Date(),
  showLabor = false,
  showTime = false,
  showCustomers = false,
}: {
  now?: () => Date;
  /** Labor dollars are the owner's (PAY_RATES_MANAGE, Q-45). */
  showLabor?: boolean;
  /** The schedule, overtime and time-punch edits are minutes only: TIME_MANAGE. */
  showTime?: boolean;
  /** Customer names in a report need the right to see customers (CUSTOMER_VIEW). */
  showCustomers?: boolean;
}) {
  // The shop's business day from the hub's zone and cutoff, the same day Daily close opens on.
  const shop = useShopTime();
  const today = businessDate(now(), shop);
  const [where, go] = useReportsLocation();
  const [compare, setCompare] = useCompare();
  // Until someone picks dates, the range follows today (it can move once the hub answers).
  const from = where.from ?? where.to ?? today;
  const to = where.to ?? where.from ?? today;
  const valid = from !== '' && to !== '' && from <= to;
  const tabs = tabsFor({ labor: showLabor, customers: showCustomers, time: showTime });
  const current = tabs.find((t) => t.key === where.tab) ?? tabs[0];
  const tab = current?.key ?? 'overview';
  const presets = presetsFor(today);

  const client = useQueryClient();
  const updatedAt = useSyncExternalStore(
    (notify) => client.getQueryCache().subscribe(notify),
    () => arrivedAt(client, from, to),
  );
  const loading =
    useIsFetching({ predicate: (q) => isReportQuery(q, from, to) && q.getObserversCount() > 0 }) >
    0;

  const panelRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<ReportTabKey, HTMLButtonElement>());
  const chooseTab = (key: ReportTabKey) => {
    go({ tab: key, from: where.from, to: where.to });
  };
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.key === tab);
    const index =
      event.key === 'ArrowRight'
        ? (at + 1) % tabs.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : -1;
    const next = tabs[index];
    if (next === undefined) return;
    event.preventDefault();
    chooseTab(next.key);
    tabRefs.current.get(next.key)?.focus();
  };
  const setDates = (range: { from: string; to: string }, mode: 'push' | 'replace') => {
    go({ tab: where.tab, from: range.from, to: range.to }, mode);
  };
  // RPT-R56: "Show this day" from a trend day sets both dates to it.
  const showDay = (day: string) => {
    setDates({ from: day, to: day }, 'push');
  };

  return (
    <section className="reports" aria-labelledby="reports-title">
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
        detail={`${current?.label ?? 'Overview'} tab, ${describeRange(from, to)}`.replace(
          /, $/,
          '',
        )}
        shop={shop}
        now={now}
      />
      <div className="reports-sticky">
        <div className="reports-datebar">
          <div className="reports-range" role="group" aria-label="Dates">
            {presets.map((p) => {
              const on = p.from === from && p.to === to;
              return (
                <button
                  key={p.label}
                  type="button"
                  className={`btn${on ? ' btn-selected' : ''}`}
                  aria-pressed={on}
                  onClick={() => {
                    // Today follows the clock (no dates in the address); the rest are fixed.
                    if (p.label === 'Today') go({ tab: where.tab, from: undefined, to: undefined });
                    else setDates(p, 'push');
                  }}
                >
                  {p.label}
                </button>
              );
            })}
            {/* The two dates wrap together, never one on each row. */}
            <div className="reports-dates">
              <label className="reports-date">
                From
                <input
                  type="date"
                  value={from}
                  max={to}
                  onChange={(e) => {
                    setDates({ from: e.target.value, to }, 'replace');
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
                    setDates({ from, to: e.target.value }, 'replace');
                  }}
                />
              </label>
            </div>
            {/* RPT-R56: what the summary and the trend compare these dates with. */}
            <label className="reports-date reports-compare">
              Compare with
              <select
                value={compare}
                onChange={(e) => {
                  setCompare(e.target.value as ReportCompareMode);
                }}
              >
                {COMPARE_CHOICES.map((c) => (
                  <option key={c.mode} value={c.mode}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <InfoTip term="Compare with" define="compareWith" />
          </div>
          <div className="reports-when">
            <p className="reports-words" aria-live="polite">
              {describeRange(from, to)}
            </p>
            {updatedAt > 0 && (
              <p className="reports-updated" aria-live="polite">
                Updated {formatShopTime(updatedAt, shop.timeZone)}
              </p>
            )}
            <button
              type="button"
              className="btn btn-small"
              disabled={!valid || loading}
              onClick={() => {
                void client.invalidateQueries({
                  predicate: (q) => isReportQuery(q, from, to),
                });
              }}
            >
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                window.print();
              }}
            >
              Print
            </button>
          </div>
        </div>
        <div className="reports-tabs" role="tablist" aria-label="Reports" onKeyDown={onTabKey}>
          {tabs.map((t) => (
            <button
              key={t.key}
              ref={(el) => {
                if (el === null) tabRefs.current.delete(t.key);
                else tabRefs.current.set(t.key, el);
              }}
              type="button"
              role="tab"
              id={`reports-tab-${t.key}`}
              className="reports-tab"
              aria-selected={t.key === tab}
              aria-controls="reports-tabpanel"
              tabIndex={t.key === tab ? 0 : -1}
              onClick={() => {
                chooseTab(t.key);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {!valid && (
        <div className="banner banner-error" role="alert">
          The start date must be on or before the end date.
        </div>
      )}
      {valid && (
        <div
          key={tab}
          ref={panelRef}
          className="reports-tabpanel"
          role="tabpanel"
          id="reports-tabpanel"
          aria-labelledby={`reports-tab-${tab}`}
        >
          <JumpNav within={panelRef} />
          {/* RPT-R56: a count or amount opens the orders behind it, for the same dates. */}
          <DrillHost from={from} to={to} onShowDay={showDay}>
            <TabBody
              tab={tab}
              from={from}
              to={to}
              today={today}
              showLabor={showLabor}
              showTime={showTime}
              compare={compare}
            />
          </DrillHost>
        </div>
      )}
    </section>
  );
}

/**
 * Each tab asks the hub only for its own reports and shows nothing while its numbers are empty
 * or the person may not see them.
 */
function TabBody({
  tab,
  from,
  to,
  today,
  showLabor,
  showTime,
  compare,
}: {
  tab: ReportTabKey;
  from: string;
  to: string;
  today: string;
  showLabor: boolean;
  showTime: boolean;
  compare: ReportCompareMode;
}) {
  switch (tab) {
    case 'overview':
      return (
        <>
          <SummarySection from={from} to={to} part="overview" compare={compare} />
          <OverviewNeedsALook from={from} to={to} />
        </>
      );
    case 'sales':
      return (
        <>
          <SummarySection from={from} to={to} part="sales" />
          <TrendSection from={from} to={to} part="sales" compare={compare} />
          <SalesReportSection from={from} to={to} part="sales" />
          <HourlySection from={from} to={to} />
        </>
      );
    case 'menu':
      return (
        <>
          <SummarySection from={from} to={to} part="menu" />
          <TrendSection from={from} to={to} part="menu" />
          <SalesReportSection from={from} to={to} part="menu" />
        </>
      );
    case 'food':
      return <UsageSection from={from} to={to} />;
    case 'labor':
      return (
        <LaborSection from={from} to={to} today={today} showLabor={showLabor} showTime={showTime} />
      );
    case 'delivery':
      return (
        <>
          <ServiceSection from={from} to={to} part="delivery" />
          <DeliverySection from={from} to={to} />
        </>
      );
    case 'kitchen':
      return <ServiceSection from={from} to={to} part="kitchen" />;
    case 'loss':
      return (
        <>
          <OperationsSection from={from} to={to} />
          <ExceptionsSection from={from} to={to} />
        </>
      );
    case 'customers':
      return <CustomerInsightsSection from={from} to={to} />;
    case 'money':
      return (
        <>
          <SalesReportSection from={from} to={to} part="money" />
          <TillSection from={from} to={to} />
        </>
      );
  }
}
