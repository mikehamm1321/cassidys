import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import type { ReportDrill, ReportDrillFilters, ReportDrillRow } from '@cassidys/contracts';
import { getReportOrders } from '../../api/report-drill';
import { describeError } from '../../state/useMenuEditor';
import { formatBusinessDate, formatBusinessWeekday, formatShopTime } from '../../model/shop-time';
import { Modal } from '../Modal';
import { dollarsText } from './charts';
import './DrillDialog.css';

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
const STATUS: Record<string, string> = {
  ACCEPTED: 'Accepted',
  IN_PRODUCTION: 'In the kitchen',
  READY: 'Ready',
  PICKED_UP: 'Picked up',
  SERVED: 'Served',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  COMPLETED: 'Completed',
};
const PAYMENT: Record<string, string> = {
  UNPAID: 'Unpaid',
  PARTIALLY_PAID: 'Part paid',
  PAID: 'Paid',
  PARTIALLY_REFUNDED: 'Part refunded',
  REFUNDED: 'Refunded',
  COMPED: 'Comped',
  DISPUTED: 'Disputed',
};

/** What a tap on a report figure asks for: a title naming it and the filters behind it. */
export interface DrillRequest {
  /** Names the figure, e.g. "Counter orders" or "Deliveries by Dee". */
  title: string;
  filters: ReportDrillFilters;
  /** A day column of the trend: the dialog also offers "Show this day". */
  day?: string;
}

interface DrillApi {
  open: (request: DrillRequest) => void;
  showDay: (date: string) => void;
}

const DrillContext = createContext<DrillApi | undefined>(undefined);

/**
 * RPT-R56 (audit G7): the drill-down's host on the Reports view. Sections inside it can open
 * the orders behind a count or amount (`DrillValue`); the dialog lists them for the dates on
 * the date bar. "Show this day" (a trend day) asks `onShowDay` to set the dates to it.
 */
export function DrillHost({
  from,
  to,
  onShowDay,
  children,
}: {
  from: string;
  to: string;
  onShowDay: (date: string) => void;
  children: ReactNode;
}) {
  const [request, setRequest] = useState<DrillRequest | undefined>(undefined);
  const open = useCallback((next: DrillRequest) => {
    setRequest(next);
  }, []);
  const api = useMemo(() => ({ open, showDay: onShowDay }), [open, onShowDay]);
  return (
    <DrillContext.Provider value={api}>
      {children}
      {request !== undefined && (
        <DrillDialog
          from={from}
          to={to}
          request={request}
          onClose={() => {
            setRequest(undefined);
          }}
          onShowDay={(date) => {
            setRequest(undefined);
            onShowDay(date);
          }}
        />
      )}
    </DrillContext.Provider>
  );
}

/** Opens the orders behind a figure; undefined outside a `DrillHost` (the figure stays text). */
export function useDrill(): DrillApi['open'] | undefined {
  return useContext(DrillContext)?.open;
}

/** Sets the date bar to one day; undefined outside a `DrillHost`. */
export function useShowDay(): DrillApi['showDay'] | undefined {
  return useContext(DrillContext)?.showDay;
}

/**
 * A count or amount that opens the orders behind it: a button that reads as the figure (its
 * title says what it opens). Outside a `DrillHost`, or with nothing behind it, plain text.
 */
export function DrillValue({
  title,
  filters,
  day,
  empty = false,
  fallback,
  children,
}: {
  title: string;
  filters: ReportDrillFilters;
  day?: string;
  /** Nothing behind it (a zero): no button. */
  empty?: boolean;
  /** Shown instead when there is no button (default: the children as text). */
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const open = useDrill();
  if (open === undefined || empty) return <>{fallback === undefined ? children : fallback}</>;
  return (
    <button
      type="button"
      className="rc-drill"
      title={`Show the orders: ${title}`}
      onClick={() => {
        open({ title, filters, ...(day === undefined ? {} : { day }) });
      }}
    >
      {children}
    </button>
  );
}

/**
 * The orders behind a figure, in a modal list over the page: focus stays inside (Tab and
 * Shift+Tab go round), Escape or Close shuts it and gives focus back to the figure. Each row
 * is an order: number, day and time sent, channel and type, who took it, net, refunds and
 * status. Never a customer. The hub sends at most 200, the newest; the line above says how
 * many there are in all. There is no order screen in the back office yet, so a row is the end.
 */
function DrillDialog({
  from,
  to,
  request,
  onClose,
  onShowDay,
}: {
  from: string;
  to: string;
  request: DrillRequest;
  onClose: () => void;
  onShowDay: (date: string) => void;
}) {
  const [host] = useState(() => document.createElement('div'));
  // A layout effect: the host is in the page before the Modal's own effect focuses inside it.
  useLayoutEffect(() => {
    const pressed = document.activeElement;
    document.body.appendChild(host);
    const quieted: HTMLElement[] = [];
    for (const child of [...document.body.children]) {
      if (child === host || !(child instanceof HTMLElement) || child.hasAttribute('inert'))
        continue;
      child.setAttribute('inert', '');
      quieted.push(child);
    }
    return () => {
      for (const el of quieted) el.removeAttribute('inert');
      host.remove();
      if (pressed instanceof HTMLElement && pressed.isConnected) pressed.focus();
    };
  }, [host]);

  const orders = useQuery({
    queryKey: ['report-drill', from, to, request.filters],
    queryFn: () => getReportOrders(from, to, request.filters),
    retry: false,
  });
  // A figure for one day of a longer range (a day column) names that day, not the whole range.
  const oneDay = request.filters.date ?? (from === to ? from : undefined);
  const range =
    oneDay !== undefined
      ? formatBusinessDate(oneDay)
      : `${formatBusinessDate(from)} to ${formatBusinessDate(to)}`;

  return createPortal(
    <Modal title={request.title} className="drill-scrim" onEscape={onClose}>
      <div className="drill-head">
        <p className="muted drill-range">{range}</p>
        <button type="button" className="btn btn-small drill-close" onClick={onClose}>
          Close
        </button>
      </div>
      {request.day !== undefined && (
        <div className="drill-actions">
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (request.day !== undefined) onShowDay(request.day);
            }}
          >
            Show this day
          </button>
        </div>
      )}
      {orders.isPending && (
        <p className="loading" role="status">
          Loading the orders…
        </p>
      )}
      {orders.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the orders: {describeError(orders.error)}
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              void orders.refetch();
            }}
          >
            Try again
          </button>
        </div>
      )}
      {orders.data !== undefined && (
        <DrillList r={orders.data} single={request.filters.order !== undefined} />
      )}
    </Modal>,
    host,
  );
}

const ordersText = (n: number) => `${String(n)} ${n === 1 ? 'order' : 'orders'}`;

function DrillList({ r, single }: { r: ReportDrill; single: boolean }) {
  const manyDays = r.from !== r.to;
  return (
    <>
      <p className="drill-summary" role="status">
        {ordersText(r.total)} · {dollarsText(r.totals.netCents)} net
        {r.totals.refundCents !== 0 && (
          <>
            {' '}
            · {dollarsText(r.totals.refundCents)} refunded on these dates ·{' '}
            {dollarsText(r.totals.netAfterRefundsCents)} after refunds
          </>
        )}
      </p>
      {r.truncated && (
        <p className="banner banner-info" role="status">
          Showing the newest {r.rows.length} of {r.total}. The totals above count all of them.
        </p>
      )}
      {r.rows.length === 0 ? (
        <p className="reports-empty">
          {single
            ? 'This order is not in the sales for these dates: it was cancelled, or it belongs to another business day.'
            : 'No orders behind this figure.'}
        </p>
      ) : (
        <div className="table-scroll drill-scroll">
          <table className="grid-table reports-table drill-table" aria-label="Orders">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Sent</th>
                <th scope="col">Channel</th>
                <th scope="col">Taken by</th>
                <th scope="col" className="num">
                  Net
                </th>
                <th scope="col" className="num">
                  Refunds
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {r.rows.map((row) => (
                <Row key={row.orderId} row={row} timeZone={r.timeZone} manyDays={manyDays} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Row({
  row,
  timeZone,
  manyDays,
}: {
  row: ReportDrillRow;
  timeZone: string;
  manyDays: boolean;
}) {
  return (
    <tr className="drill-row">
      <td>
        {row.displayNumber === null ? '—' : `#${String(row.displayNumber)}`}
        {manyDays && (
          <span className="muted">
            {' '}
            {formatBusinessWeekday(row.businessDate)} {formatBusinessDate(row.businessDate)}
          </span>
        )}
      </td>
      <td>{row.sentAt === null ? '—' : formatShopTime(row.sentAt, timeZone)}</td>
      <td>
        {CHANNEL[row.channel] ?? row.channel}
        <span className="muted"> · {ORDER_TYPE[row.fulfillmentType] ?? row.fulfillmentType}</span>
      </td>
      <td>
        {row.takenBy.kind === 'EMPLOYEE' ? (
          row.takenBy.name
        ) : (
          <span className="muted">{row.takenBy.name}</span>
        )}
      </td>
      <td className="num">{dollarsText(row.netCents)}</td>
      <td className="num">{row.refundCents === 0 ? '—' : dollarsText(row.refundCents)}</td>
      <td>
        {STATUS[row.status] ?? row.status}
        <span className="muted"> · {PAYMENT[row.paymentStatus] ?? row.paymentStatus}</span>
      </td>
    </tr>
  );
}
