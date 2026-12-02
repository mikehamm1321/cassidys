import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FulfillmentAction,
  FulfillmentStatus,
  FulfillmentType,
  OrderSnapshot,
  OrderSummary,
} from '@cassidys/contracts';
import { Button, Sheet, useToast } from '@cassidys/ui';
import { ApiError, describeError, fulfillmentAction, getOrder, listOrders } from '../api';
import { money } from '../order/menuView';
import { kitchenText } from '../order/ticketView';
import type { LocalOrder, TakenPayment } from '../outbox/types';
import { takenBadge, takenFor } from '../payments/takenPayments';
import { localFromSnapshot } from '../sync';
import { payable } from '../order/finish/useFinishPay';
import { EDITABLE_STATUSES, orderLabel } from '@cassidys/domain';
import { formatShopTime, rememberShopTimeZone, shopTimeZone } from '../shell/shopTime';
import { boardDay, businessToday, formatBusinessDate, groupByBusinessDay } from './businessDay';
import { STATUS_LABEL, TYPE_LABEL, boardActions, owedLabel, stepsForOthers } from './actions';
import { PaymentRecordSheet } from '../order/PaymentRecordSheet';
import { OnlineOrderingSwitch } from '../online/OnlineOrderingSwitch';
import { ReceiptButton } from '../printing/ReceiptButton';
import { CounterRowLine, CounterSheetList, counterSpoken } from './CounterItems';
import { CANCEL_AFTER_SALE_FROM, CancelAfterSale } from './CancelAfterSale';
import {
  CompleteTicketSheet,
  completePaidTicket,
  completesByTicket,
  ticketCompletable,
  ticketPaid,
} from './CompleteTicket';

/** What the payment state of a finished order reads as on the board's order sheet. */
const PAYMENT_LABEL: Partial<Record<OrderSnapshot['paymentStatus'], string>> = {
  PAID: 'Paid',
  PARTIALLY_REFUNDED: 'Paid, part refunded',
  REFUNDED: 'Refunded',
};

/** A cancelled order that still holds recorded money: its payment record stays one tap away. */
const holdsMoney = (s: OrderSnapshot): boolean =>
  s.fulfillmentStatus === 'CANCELLED' && ['PAID', 'PARTIALLY_PAID'].includes(s.paymentStatus);

/** "Unpaid" or "Partly paid" (owedLabel), one style family: `pos-board-owed`. */
function OwedWord({ label, kind }: { label: string | null; kind: 'small' | 'span' }) {
  if (label === null) return null;
  const className = `pos-board-owed ${label === 'Unpaid' ? 'pos-board-unpaid' : 'pos-board-partpaid'}`;
  return kind === 'small' ? (
    <small className={className}> · {label}</small>
  ) : (
    <span className={className}> · {label}</span>
  );
}

/** The money word in a row's spoken name: "unpaid, " or "partly paid, ", else nothing. */
const owedPart = (o: OrderSummary): string => {
  const label = owedLabel(o.fulfillmentStatus, o.paymentStatus);
  return label === null ? '' : `${label.toLowerCase()}, `;
};

export type StatusFilter =
  'AI' | 'WEB' | 'OPEN' | 'DRAFTS' | 'READY' | 'DONE' | 'CANCELLED' | 'ALL';
type TypeFilter = 'ALL' | FulfillmentType;
type TimeFilter = 'ALL' | 'NOW' | 'LATER';

const STATUS_FILTERS: readonly {
  id: StatusFilter;
  label: string;
  statuses: readonly FulfillmentStatus[];
  /** Only orders from this channel (AI phone orders waiting for a staff check, M7-T05). */
  channel?: OrderSummary['channel'];
}[] = [
  { id: 'AI', label: 'AI orders', statuses: ['DRAFT'], channel: 'AI_PHONE' },
  // Orders from the shop's website wait here until a person sends them (M8-T02b).
  { id: 'WEB', label: 'Web orders', statuses: ['DRAFT'], channel: 'WEB' },
  {
    id: 'OPEN',
    label: 'Open',
    statuses: ['ACCEPTED', 'IN_PRODUCTION', 'READY', 'OUT_FOR_DELIVERY'],
  },
  { id: 'READY', label: 'Ready', statuses: ['READY'] },
  { id: 'DRAFTS', label: 'Drafts', statuses: ['DRAFT'] },
  { id: 'DONE', label: 'Done', statuses: ['PICKED_UP', 'SERVED', 'DELIVERED', 'COMPLETED'] },
  { id: 'CANCELLED', label: 'Cancelled', statuses: ['CANCELLED'] },
  { id: 'ALL', label: 'All', statuses: [] },
];
const TYPE_FILTERS: readonly { id: TypeFilter; label: string }[] = [
  { id: 'ALL', label: 'All types' },
  { id: 'DELIVERY', label: 'Delivery' },
  { id: 'PICKUP', label: 'Pickup' },
  { id: 'DINE_IN', label: 'Dine-in' },
  // No Catering chip: the owner has no catering (Q-62). The type stays in the data model, so an
  // older catering order still shows under "All types" with its type in words (TYPE_LABEL).
];
const TIME_FILTERS: readonly { id: TimeFilter; label: string }[] = [
  { id: 'ALL', label: 'Any time' },
  { id: 'NOW', label: 'Now' },
  { id: 'LATER', label: 'Scheduled' },
];

/** An order in one of these is finished; the "never finished" note is about the others. */
const FINISHED: readonly FulfillmentStatus[] = [
  'PICKED_UP',
  'SERVED',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
];
// Times follow the shop (shell/shopTime), whichever zone this terminal is set to.
const clock = (iso: string, timeZone?: string): string => formatShopTime(iso, timeZone);
/** "#57", or before an order taken ahead has its number (Q-79): "Sat 6:00 PM · Dana". */
const number = (o: OrderSummary): string =>
  orderLabel(
    { displayNumber: o.displayNumber, scheduledAt: o.scheduledAt, customerName: o.customerName },
    { timeZone: shopTimeZone(o.scheduleTimeZone) },
  );
const snapshotLabel = (s: OrderSnapshot, zone?: string): string =>
  orderLabel(
    {
      displayNumber: s.displayNumber,
      scheduledAt: s.fulfillment.scheduledAt,
      customerName: s.customer?.name,
    },
    { timeZone: shopTimeZone(zone) },
  );
const calendar = (iso: string, zone?: string): string => {
  const timeZone = shopTimeZone(zone);
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...(timeZone === undefined ? {} : { timeZone }),
  });
};

interface Detail {
  summary: OrderSummary;
  snapshot?: OrderSnapshot;
  busy: boolean;
}

/** Safety net under the realtime feed: a missed event costs at most this long. */
export const BOARD_POLL_MS = 30_000;

export interface OrdersBoardProps {
  /** Bump to refetch (the shell does on every realtime order event). */
  refreshKey: number;
  /** The tab to open on ("AI" from the AI-orders banner). */
  initialFilter?: StatusFilter | undefined;
  /** Fallback refetch interval; tests shorten it. */
  pollMs?: number | undefined;
  /** An order the hub still lets staff edit (draft or sent) opens in the order screen. */
  /** `filter`: the tab it was opened from, to come back to. */
  /** `how` "pay": straight to the order's pay sheet (D-6: Pay on an order that still owes). */
  onOpenOrder: (order: LocalOrder, filter: StatusFilter, how?: 'pay') => void;
  onBack: () => void;
  /** PAYMENT_RECORD: a completed order shows Payment (what was recorded, and refunds). */
  canSeePayments?: boolean | undefined;
  /** REFUND: may record money given back on a completed order (M6-T06c2). */
  canRefund?: boolean | undefined;
  /** The hub takes orders from the shop's website: show the Web orders tab and its switch. */
  onlineOrdering?: boolean | undefined;
  /** ORDER_EDIT: may pause and resume the website. */
  canPauseOnline?: boolean | undefined;
  /** DELIVERY_RUN_MANAGE: only a manager switches website delivery on or off. */
  canSwitchWebDelivery?: boolean | undefined;
  /** The signed-in person's permissions: only the steps they may take are offered (Q-83). */
  permissions?: readonly string[] | undefined;
  /** The current time, for telling today from earlier days. Tests hand in a fixed one. */
  now?: (() => Date) | undefined;
  /** R-76: payments taken on this terminal while the hub was away, not recorded yet. */
  takenPayments?: readonly TakenPayment[] | undefined;
}

/**
 * Open orders board (M3-T14): every order of this location from GET
 * /v1/orders, filtered by status group, type and time, kept fresh by the
 * realtime feed. Tapping an order shows its lines and the next lifecycle
 * steps the hub allows (`boardActions`); the hub still enforces every step.
 * Drafts open in the order screen; editing a sent order is M3-T11.
 */
export function OrdersBoard({
  refreshKey,
  initialFilter = 'OPEN',
  pollMs = BOARD_POLL_MS,
  onOpenOrder,
  onBack,
  canSeePayments = false,
  canRefund = false,
  onlineOrdering = false,
  canPauseOnline = false,
  canSwitchWebDelivery = false,
  permissions,
  now = () => new Date(),
  takenPayments = [],
}: OrdersBoardProps) {
  /** "Cash taken, not recorded" for an order with such a note (R-76), else nothing. */
  const takenWords = (orderId: string): string | undefined => {
    const taken = takenFor(takenPayments, orderId);
    return taken === undefined ? undefined : takenBadge(taken);
  };
  const toast = useToast();
  /** The completed order whose payment record is open (in place of its order sheet). */
  const [paymentOf, setPaymentOf] = useState<OrderSnapshot | null>(null);
  /** The order being cancelled after it left or was finished (Q-81): reason, then manager PIN. */
  const [cancelOf, setCancelOf] = useState<OrderSnapshot | null>(null);
  /** Note 12: the order whose Complete ticket sheet (Cash or Credit, amount, Done) is open. */
  const [ticketOf, setTicketOf] = useState<OrderSnapshot | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialFilter);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('ALL');
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('ALL');
  const [orders, setOrders] = useState<OrderSummary[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [detail, setDetail] = useState<Detail | null>(null);

  const statuses = useMemo(
    () => STATUS_FILTERS.find((f) => f.id === statusFilter)?.statuses ?? [],
    [statusFilter],
  );
  const channel = STATUS_FILTERS.find((f) => f.id === statusFilter)?.channel;
  const generation = useRef(0);
  const load = useCallback(async () => {
    const current = ++generation.current;
    try {
      const result = await listOrders({
        statuses,
        channel,
        limit: 200,
        ...(timeFilter === 'ALL' ? {} : { scheduled: timeFilter === 'LATER' ? 'ONLY' : 'NONE' }),
      });
      if (current !== generation.current) return;
      // Every order carries the shop's zone: remember it for the screens that have none.
      rememberShopTimeZone(result.find((o) => o.scheduleTimeZone !== undefined)?.scheduleTimeZone);
      setOrders(result);
      setError(undefined);
    } catch (e) {
      if (current === generation.current) setError(describeError(e));
    }
  }, [statuses, channel, timeFilter]);
  useEffect(() => {
    void load();
  }, [load, refreshKey]);
  useEffect(() => {
    const timer = setInterval(() => {
      void load();
    }, pollMs);
    return () => {
      clearInterval(timer);
    };
  }, [load, pollMs]);

  const visible = useMemo(
    () =>
      (orders ?? []).filter(
        (o) =>
          (channel === undefined || o.channel === channel) &&
          (typeFilter === 'ALL' || o.fulfillmentType === typeFilter) &&
          (timeFilter === 'ALL' ||
            (timeFilter === 'NOW' ? o.scheduledAt === null : o.scheduledAt !== null)),
      ),
    [orders, channel, typeFilter, timeFilter],
  );

  // Today's business day first, then the days before it (never hidden, never merged in).
  const today = businessToday(
    now(),
    visible.find((o) => o.scheduleTimeZone !== undefined)?.scheduleTimeZone,
  );
  const groups = groupByBusinessDay(visible, today);

  const entries = [
    ...groups.today.map((o) => ({ o, earlier: false })),
    ...groups.earlier.map((o) => ({ o, earlier: true })),
  ];
  const hasEarlier = groups.earlier.length > 0;

  const open = async (summary: OrderSummary) => {
    setDetail({ summary, busy: true });
    try {
      const snapshot = await getOrder(summary.id);
      setDetail({ summary, snapshot, busy: false });
    } catch (e) {
      setDetail(null);
      toast.show({ kind: 'error', title: 'Could not open the order', message: describeError(e) });
    }
  };

  const act = async (snapshot: OrderSnapshot, action: FulfillmentAction, label: string) => {
    setDetail((d) => (d === null ? d : { ...d, busy: true }));
    try {
      const next = await fulfillmentAction(snapshot.id, snapshot.revision, action);
      setDetail((d) => (d === null ? d : { ...d, snapshot: next, busy: false }));
      toast.show({ kind: 'success', title: `Order ${snapshotLabel(next)}: ${label}` });
      void load();
    } catch (e) {
      // A stale revision means another terminal moved it: show the fresh state, keep the sheet.
      const fresh =
        e instanceof ApiError && e.status === 409
          ? await getOrder(snapshot.id).catch(() => undefined)
          : undefined;
      setDetail((d) =>
        d === null ? d : { ...d, busy: false, ...(fresh === undefined ? {} : { snapshot: fresh }) },
      );
      toast.show({
        kind: 'error',
        title: `Could not mark the order ${label.toLowerCase()}`,
        message: describeError(e),
      });
    }
  };

  /** Cancelled after the sale: the money given back is recorded next, on the payment record. */
  const cancelledAfterSale = (next: OrderSnapshot) => {
    setCancelOf(null);
    setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next, busy: false } : d));
    toast.show({ kind: 'success', title: `Order ${snapshotLabel(next)} cancelled` });
    if (holdsMoney(next)) {
      if (canSeePayments) setPaymentOf(next);
      else
        toast.show({
          kind: 'info',
          title: 'This order was paid',
          message: 'Ask a manager to record the money given back.',
          durationMs: 0,
        });
    }
    void load();
  };

  /** Note 12: the hub completed the order; show it as the hub has it now. */
  const ticketCompleted = (order: OrderSnapshot, changeCents: number) => {
    setTicketOf(null);
    toast.show({
      kind: 'success',
      title: `Order ${snapshotLabel(order)} completed`,
      ...(changeCents > 0 ? { message: `Change due ${money(changeCents)}`, durationMs: 0 } : {}),
    });
    void getOrder(order.id).then(
      (next) => {
        setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next, busy: false } : d));
      },
      () => undefined,
    );
    void load();
  };

  /** Complete ticket: paid in full completes with one tap; otherwise the pay step opens. */
  const startTicket = async (snapshot: OrderSnapshot) => {
    if (!ticketPaid(snapshot)) {
      setTicketOf(snapshot);
      return;
    }
    setDetail((d) => (d === null ? d : { ...d, busy: true }));
    try {
      await completePaidTicket(snapshot);
      ticketCompleted(snapshot, 0);
    } catch (e) {
      setDetail((d) => (d === null ? d : { ...d, busy: false }));
      toast.show({
        kind: 'error',
        title: `Could not complete order ${snapshotLabel(snapshot)}`,
        message: describeError(e),
      });
    }
  };

  // Esc goes back to the order-type screen when no sheet is open (BLUEPRINT §13.4).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (detail !== null) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [detail, onBack]);

  const chips = <T extends string>(
    label: string,
    options: readonly { id: T; label: string }[],
    value: T,
    pick: (id: T) => void,
  ) => (
    <div className="pos-chips" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className="pos-chip ui-target"
          aria-pressed={o.id === value}
          onClick={() => {
            pick(o.id);
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );

  const snapshot = detail?.snapshot;
  return (
    <section className="pos-screen pos-board" aria-labelledby="pos-board-title">
      <header className="pos-board-head">
        <h1 id="pos-board-title" className="pos-title">
          Open orders
        </h1>
        <Button variant="secondary" shortcut="Esc" onClick={onBack}>
          New order
        </Button>
      </header>
      <div className="pos-board-filters">
        {chips(
          'Status',
          STATUS_FILTERS.filter((f) => f.id !== 'WEB' || onlineOrdering),
          statusFilter,
          setStatusFilter,
        )}
        {/* Type and time sit side by side, so the three groups take two rows at 1024 px, not three. */}
        <div className="pos-board-filters-more">
          {chips('Type', TYPE_FILTERS, typeFilter, setTypeFilter)}
          {chips('Time', TIME_FILTERS, timeFilter, setTimeFilter)}
        </div>
      </div>
      {onlineOrdering && statusFilter === 'WEB' && (
        <>
          <OnlineOrderingSwitch
            canChange={canPauseOnline}
            canChangeDelivery={canSwitchWebDelivery}
          />
          <p className="pos-muted">
            Each web order waits here until someone opens it and sends it to the kitchen. The
            customer is told &quot;accepted&quot; only then. Not paid yet: they pay at pickup, or
            the driver on a delivery.
          </p>
        </>
      )}
      {error !== undefined && (
        <p className="pos-banner pos-banner-warning" role="alert">
          Could not load orders from the hub: {error}{' '}
          <Button
            variant="secondary"
            onClick={() => {
              void load();
            }}
          >
            Try again
          </Button>
        </p>
      )}
      {orders === undefined && error === undefined && (
        <p className="pos-muted" role="status">
          Loading orders…
        </p>
      )}
      {orders !== undefined && visible.length === 0 && (
        <p className="pos-muted">No orders match.</p>
      )}
      <ol className="pos-board-list" aria-label="Orders">
        {entries.map(({ o, earlier }, index) => (
          <Fragment key={o.id}>
            {hasEarlier && index === 0 && !earlier && (
              <li className="pos-board-group">
                <h2 className="pos-board-group-title">Today</h2>
              </li>
            )}
            {earlier && index === groups.today.length && (
              <li className="pos-board-group pos-board-group-earlier">
                <h2 className="pos-board-group-title">From earlier days</h2>
                {groups.earlier.some((e) => !FINISHED.includes(e.fulfillmentStatus)) && (
                  <p className="pos-muted">
                    These were never finished. Finish or cancel them so the day can be closed.
                  </p>
                )}
              </li>
            )}
            <li>
              <button
                type="button"
                className={`pos-board-row ui-target${earlier ? ' pos-board-row-earlier' : ''}`}
                aria-describedby={earlier ? `pos-board-day-${o.id}` : undefined}
                aria-label={`Order ${number(o)}, ${o.channel === 'AI_PHONE' ? 'AI phone order, ' : o.channel === 'WEB' ? 'Web order, ' : ''}${TYPE_LABEL[o.fulfillmentType]}, ${STATUS_LABEL[o.fulfillmentStatus]}, ${owedPart(o)}${takenWords(o.id) === undefined ? '' : `${(takenWords(o.id) ?? '').toLowerCase()}, `}${o.totalCents === null ? 'Price not ready' : money(o.totalCents)}${counterSpoken(o)}`}
                onClick={() => {
                  void open(o);
                }}
              >
                <span className="pos-board-number">{number(o)}</span>
                <span className="pos-board-type">
                  {TYPE_LABEL[o.fulfillmentType]}
                  {o.channel === 'AI_PHONE' && <small className="pos-board-ai"> · AI phone</small>}
                  {o.channel === 'WEB' && <small className="pos-board-ai"> · Web</small>}
                </span>
                <span
                  className={`pos-board-status pos-status-${o.fulfillmentStatus.toLowerCase()}`}
                >
                  {STATUS_LABEL[o.fulfillmentStatus]}
                  <OwedWord label={owedLabel(o.fulfillmentStatus, o.paymentStatus)} kind="small" />
                  {takenWords(o.id) !== undefined && (
                    <small className="pos-board-owed pos-board-unpaid pos-board-taken">
                      {' '}
                      · {takenWords(o.id)}
                    </small>
                  )}
                </span>
                <span className="pos-board-time">
                  {earlier && (
                    <strong className="pos-board-day" id={`pos-board-day-${o.id}`}>
                      {formatBusinessDate(boardDay(o, today))}
                    </strong>
                  )}
                  {o.scheduledAt === null
                    ? clock(o.updatedAt, o.scheduleTimeZone)
                    : `for ${clock(o.scheduledAt, o.scheduleTimeZone)} · ${calendar(o.scheduledAt, o.scheduleTimeZone)}`}
                  {o.scheduledFireAt && (
                    <small className="pos-board-schedule">
                      Kitchen start: {clock(o.scheduledFireAt, o.scheduleTimeZone)}
                      {calendar(o.scheduledFireAt, o.scheduleTimeZone) !==
                      calendar(o.scheduledAt ?? o.scheduledFireAt, o.scheduleTimeZone)
                        ? ` · ${calendar(o.scheduledFireAt, o.scheduleTimeZone)}`
                        : ''}
                    </small>
                  )}
                  {o.scheduleIssue && (
                    <strong className="pos-board-schedule">{o.scheduleIssue}</strong>
                  )}
                  {o.promisedAt && !o.scheduledAt && (
                    <small className="pos-board-schedule">
                      Estimated by: {clock(o.promisedAt, o.scheduleTimeZone)} ·{' '}
                      {calendar(o.promisedAt, o.scheduleTimeZone)}
                    </small>
                  )}
                </span>
                <span className="pos-board-lines">
                  {o.lineCount} {o.lineCount === 1 ? 'item' : 'items'}
                </span>
                <span className="pos-board-total">
                  {o.totalCents === null ? 'Price not ready' : money(o.totalCents)}
                </span>
                <CounterRowLine order={o} />
              </button>
            </li>
          </Fragment>
        ))}
      </ol>

      {paymentOf !== null && (
        <PaymentRecordSheet
          key={paymentOf.id}
          orderId={paymentOf.id}
          revision={paymentOf.revision}
          displayNumber={paymentOf.displayNumber}
          canRefund={canRefund}
          onChanged={() => {
            // The order moved on by a revision: show it as the hub has it now.
            void getOrder(paymentOf.id).then(
              (next) => {
                setPaymentOf((open) => (open?.id === next.id ? next : open));
                setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next } : d));
              },
              () => undefined,
            );
            void load();
          }}
          onClose={() => {
            // Whatever happened in there (also a press nobody answered): show the hub's state.
            const id = paymentOf.id;
            setPaymentOf(null);
            void getOrder(id).then(
              (next) => {
                setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next } : d));
              },
              () => undefined,
            );
            void load();
          }}
        />
      )}
      {cancelOf !== null && (
        <CancelAfterSale
          key={cancelOf.id}
          order={cancelOf}
          onCancelled={cancelledAfterSale}
          onClose={() => {
            setCancelOf(null);
            // Refused or closed: show the order as the hub has it now.
            const id = cancelOf.id;
            void getOrder(id).then(
              (next) => {
                setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next } : d));
              },
              () => undefined,
            );
          }}
        />
      )}
      {ticketOf !== null && (
        <CompleteTicketSheet
          key={ticketOf.id}
          order={ticketOf}
          onCompleted={(result) => {
            ticketCompleted(ticketOf, result.payment?.changeCents ?? 0);
          }}
          onPartPaid={() => {
            void load();
          }}
          onClose={() => {
            const id = ticketOf.id;
            setTicketOf(null);
            void getOrder(id).then(
              (next) => {
                setDetail((d) => (d?.summary.id === next.id ? { ...d, snapshot: next } : d));
              },
              () => undefined,
            );
          }}
        />
      )}
      {detail !== null && paymentOf === null && cancelOf === null && ticketOf === null && (
        <Sheet
          open
          side="right"
          onClose={() => {
            setDetail(null);
          }}
          title={`Order ${number(detail.summary)} · ${TYPE_LABEL[detail.summary.fulfillmentType]}`}
          actions={
            <>
              {snapshot !== undefined && EDITABLE_STATUSES.includes(snapshot.fulfillmentStatus) && (
                <Button
                  size="lg"
                  variant="secondary"
                  onClick={() => {
                    setDetail(null);
                    onOpenOrder(localFromSnapshot(snapshot), statusFilter);
                  }}
                >
                  {snapshot.fulfillmentStatus === 'DRAFT' ? 'Open draft' : 'Edit order'}
                </Button>
              )}
              {/* D-6: paying at pickup is the most common thing done from here. The order
                  opens with its pay sheet; the hub still decides what is due. */}
              {canSeePayments &&
                snapshot !== undefined &&
                EDITABLE_STATUSES.includes(snapshot.fulfillmentStatus) &&
                payable(localFromSnapshot(snapshot)) && (
                  <Button
                    size="lg"
                    // Note 12: Complete ticket is the one primary button where it is offered.
                    variant={ticketCompletable(snapshot) ? 'secondary' : 'primary'}
                    onClick={() => {
                      setDetail(null);
                      onOpenOrder(localFromSnapshot(snapshot), statusFilter, 'pay');
                    }}
                  >
                    Pay
                  </Button>
                )}
              {/* Note 12 (owner, 2026-11-25): pickup and dine-in finish with one Complete
                  ticket (Cash or Credit, amount, Done); Ready stays on the kitchen screen. */}
              {canSeePayments && snapshot !== undefined && ticketCompletable(snapshot) && (
                <Button
                  size="lg"
                  variant="primary"
                  disabled={detail.busy}
                  onClick={() => {
                    void startTicket(snapshot);
                  }}
                >
                  Complete ticket
                </Button>
              )}
              {snapshot !== undefined &&
                boardActions(snapshot.fulfillmentStatus, snapshot.fulfillment.type, permissions)
                  .filter(
                    (step) =>
                      !(
                        canSeePayments &&
                        completesByTicket(snapshot.fulfillment.type) &&
                        step.action !== 'FIRE'
                      ),
                  )
                  .map((step) => (
                    <Button
                      key={step.action}
                      size="lg"
                      variant={step.action === 'COMPLETED' ? 'secondary' : 'primary'}
                      disabled={detail.busy}
                      onClick={() => {
                        void act(snapshot, step.action, step.label);
                      }}
                    >
                      {step.label}
                    </Button>
                  ))}
              {canSeePayments &&
                snapshot !== undefined &&
                ((snapshot.fulfillmentStatus === 'COMPLETED' &&
                  PAYMENT_LABEL[snapshot.paymentStatus] !== undefined) ||
                  holdsMoney(snapshot)) && (
                  <Button
                    size="lg"
                    variant="secondary"
                    onClick={() => {
                      setPaymentOf(snapshot);
                    }}
                  >
                    Payment
                  </Button>
                )}
              {canSeePayments &&
                snapshot !== undefined &&
                snapshot.fulfillmentStatus !== 'DRAFT' &&
                snapshot.fulfillmentStatus !== 'CANCELLED' && (
                  <ReceiptButton key={snapshot.id} orderId={snapshot.id} />
                )}
              {snapshot !== undefined &&
                CANCEL_AFTER_SALE_FROM.includes(snapshot.fulfillmentStatus) && (
                  <Button
                    size="lg"
                    variant="danger"
                    disabled={detail.busy}
                    onClick={() => {
                      setCancelOf(snapshot);
                    }}
                  >
                    Cancel order (manager)
                  </Button>
                )}
              <Button
                size="lg"
                variant="ghost"
                onClick={() => {
                  setDetail(null);
                }}
              >
                Close
              </Button>
            </>
          }
        >
          {snapshot === undefined ? (
            <p className="pos-muted" role="status">
              Loading…
            </p>
          ) : (
            <>
              <p className="pos-board-detail-status">
                <strong>{STATUS_LABEL[snapshot.fulfillmentStatus]}</strong>
                {snapshot.fulfillmentStatus === 'COMPLETED' &&
                  PAYMENT_LABEL[snapshot.paymentStatus] !== undefined && (
                    <span> · {PAYMENT_LABEL[snapshot.paymentStatus]}</span>
                  )}
                <OwedWord
                  label={owedLabel(snapshot.fulfillmentStatus, snapshot.paymentStatus)}
                  kind="span"
                />
                {snapshot.fulfillment.scheduledAt !== undefined && (
                  <span>
                    {' '}
                    · scheduled for{' '}
                    {clock(
                      snapshot.fulfillment.scheduledAt,
                      detail.summary.scheduleTimeZone,
                    )} ·{' '}
                    {calendar(snapshot.fulfillment.scheduledAt, detail.summary.scheduleTimeZone)}
                  </span>
                )}
                {snapshot.fulfillment.tableNumber !== undefined && (
                  <span> · table {snapshot.fulfillment.tableNumber}</span>
                )}
                {snapshot.fulfillment.note !== undefined && (
                  <span> · {snapshot.fulfillment.note}</span>
                )}
              </p>
              {stepsForOthers(
                snapshot.fulfillmentStatus,
                snapshot.fulfillment.type,
                permissions,
              ).map((line) => (
                <p key={line} className="pos-muted">
                  {line}
                </p>
              ))}
              {/* The board's latest row for it: the hub's list follows edits and steps. */}
              <CounterSheetList
                order={{
                  ...(orders?.find((o) => o.id === detail.summary.id) ?? detail.summary),
                  fulfillmentStatus: snapshot.fulfillmentStatus,
                }}
              />
              {snapshot.quote.ok ? (
                <>
                  <ul className="pos-board-detail-lines">
                    {snapshot.quote.lines.map((line) => (
                      <li key={line.lineId}>
                        <span>
                          {line.quantity} × {line.kitchen.name}
                          {line.kitchen.modifiers.length > 0 && <small>{kitchenText(line)}</small>}
                        </span>
                        <span>{money(line.extendedCents)}</span>
                      </li>
                    ))}
                  </ul>
                  <dl className="pos-facts">
                    <dt>Subtotal</dt>
                    <dd>{money(snapshot.quote.subtotalCents - snapshot.quote.discountCents)}</dd>
                    <dt>Tax</dt>
                    <dd>{money(snapshot.quote.taxCents)}</dd>
                    <dt>Total</dt>
                    <dd>{money(snapshot.quote.totalCents)}</dd>
                  </dl>
                </>
              ) : (
                <p role="alert">
                  Price not ready. {snapshot.quote.errors.map((error) => error.message).join(' ')}
                </p>
              )}
            </>
          )}
        </Sheet>
      )}
    </section>
  );
}
