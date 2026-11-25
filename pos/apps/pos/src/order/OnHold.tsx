import { useCallback, useEffect, useRef, useState } from 'react';
import type { FulfillmentStatus, OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { Button, Sheet, useToast } from '@cassidys/ui';
import { describeError, getOrder, listOrders } from '../api';
import { CompleteTicketSheet, ticketCompletable } from '../board/CompleteTicket';
import { businessToday, groupByBusinessDay } from '../board/businessDay';
import { snapshotOrderLabel } from '../board/orderName';
import { TYPE_LABEL } from '../board/actions';
import type { LocalOrder } from '../outbox/types';
import { formatShopTime } from '../shell/shopTime';
import { localFromSnapshot } from '../sync';
import { money } from './menuView';

/** Sent to the shop and not finished: the statuses an order on hold can be in. */
const SENT: readonly FulfillmentStatus[] = [
  'ACCEPTED',
  'IN_PRODUCTION',
  'READY',
  'PICKED_UP',
  'SERVED',
];

/**
 * Note 11 (owner, 2026-11-25): an order on hold is a pickup or dine-in order that was sent and
 * is not paid in full. Read from the hub's own list; nothing is worked out here but the filter.
 */
export function heldOrders(orders: readonly OrderSummary[], today: string): OrderSummary[] {
  const held = orders.filter(
    (o) =>
      (o.fulfillmentType === 'PICKUP' || o.fulfillmentType === 'DINE_IN') &&
      SENT.includes(o.fulfillmentStatus) &&
      (o.paymentStatus === 'UNPAID' || o.paymentStatus === 'PARTIALLY_PAID'),
  );
  const groups = groupByBusinessDay(held, today);
  return [...groups.today, ...groups.earlier];
}

export interface OnHoldSheetProps {
  /** Open this order on the order screen, to change it. */
  onOpen: (order: LocalOrder) => void;
  /** PAYMENT_RECORD: each row also offers Complete ticket (note 12). */
  canComplete: boolean;
  onClose: () => void;
  now?: (() => Date) | undefined;
}

/**
 * Note 11: "a button on the order taking screen that says 'on hold' that brings up a list of
 * orders on hold, that can be edited without a manager pin." Today's first. A row opens the
 * order to change it (the hub asks no manager while nothing is paid on it); Complete ticket
 * takes the payment and finishes it.
 */
export function OnHoldSheet({
  onOpen,
  canComplete,
  onClose,
  now = () => new Date(),
}: OnHoldSheetProps) {
  const toast = useToast();
  const [orders, setOrders] = useState<OrderSummary[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [completing, setCompleting] = useState<OrderSnapshot | null>(null);
  const mounted = useRef(true);
  // Set again on every mount: a development build mounts, unmounts and mounts once more
  // (strict mode), and a ref left false would drop every answer from the hub.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Read at each load; a new function on each render must not start another load.
  const clock = useRef(now);
  clock.current = now;

  const load = useCallback(async () => {
    try {
      const list = await listOrders({ statuses: SENT, limit: 200 });
      if (!mounted.current) return;
      const zone = list.find((o) => o.scheduleTimeZone !== undefined)?.scheduleTimeZone;
      setOrders(heldOrders(list, businessToday(clock.current(), zone)));
      setError(undefined);
    } catch (e) {
      if (mounted.current) setError(describeError(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const fetchOrder = async (id: string): Promise<OrderSnapshot | undefined> => {
    setBusy(true);
    try {
      return await getOrder(id);
    } catch (e) {
      toast.show({ kind: 'error', title: 'Could not open the order', message: describeError(e) });
      return undefined;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (completing !== null)
    return (
      <CompleteTicketSheet
        key={completing.id}
        order={completing}
        onCompleted={(result) => {
          const change = result.payment?.changeCents ?? 0;
          toast.show({
            kind: 'success',
            title: `Order ${snapshotOrderLabel(completing)} completed`,
            ...(change > 0 ? { message: `Change due ${money(change)}`, durationMs: 0 } : {}),
          });
          setCompleting(null);
          void load();
        }}
        onPartPaid={() => {
          void load();
        }}
        onClose={() => {
          setCompleting(null);
          void load();
        }}
      />
    );

  return (
    <Sheet
      open
      title="On hold"
      onClose={onClose}
      actions={
        <Button size="lg" variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      {error !== undefined && (
        <p className="pos-banner pos-banner-error" role="alert">
          {`Could not load the orders on hold: ${error}`}
        </p>
      )}
      {orders === undefined && error === undefined && <p role="status">Loading…</p>}
      {orders?.length === 0 && (
        <p className="pos-muted" role="status">
          No orders on hold.
        </p>
      )}
      {orders !== undefined && orders.length > 0 && (
        <ul className="pos-on-hold-list" aria-label="Orders on hold">
          {orders.map((o) => {
            const number = o.displayNumber === null ? '—' : `#${String(o.displayNumber)}`;
            const time = formatShopTime(o.scheduledAt ?? o.createdAt, o.scheduleTimeZone);
            const owed =
              o.paymentStatus === 'PARTIALLY_PAID'
                ? 'Part paid'
                : o.totalCents === null
                  ? 'Price not ready'
                  : money(o.totalCents);
            const who = o.customerName ?? '';
            return (
              <li key={o.id} className="pos-on-hold-row">
                <Button
                  size="lg"
                  variant="secondary"
                  disabled={busy}
                  aria-label={`Order ${number}, ${TYPE_LABEL[o.fulfillmentType]}${who === '' ? '' : `, ${who}`}, ${time}, ${owed}`}
                  onClick={() => {
                    void fetchOrder(o.id).then((snapshot) => {
                      if (snapshot !== undefined) onOpen(localFromSnapshot(snapshot));
                    });
                  }}
                >
                  <span>{number}</span>
                  <span>{TYPE_LABEL[o.fulfillmentType]}</span>
                  {who !== '' && <span>{who}</span>}
                  <span>{time}</span>
                  <strong>{owed}</strong>
                </Button>
                {canComplete && ticketCompletableSummary(o) && (
                  <Button
                    size="lg"
                    variant="primary"
                    disabled={busy}
                    aria-label={`Complete ticket, order ${number}`}
                    onClick={() => {
                      void fetchOrder(o.id).then((snapshot) => {
                        if (snapshot !== undefined && ticketCompletable(snapshot))
                          setCompleting(snapshot);
                      });
                    }}
                  >
                    Complete ticket
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Sheet>
  );
}

/** The list's own view of Complete ticket: the kitchen has the order (not one for later). */
const ticketCompletableSummary = (o: OrderSummary): boolean => o.fulfillmentStatus !== 'ACCEPTED';

export interface OnHoldButtonProps {
  onOpen: (order: LocalOrder) => void;
  canComplete: boolean;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** The order screen's "On hold" button and the list it opens (note 11). */
export function OnHoldButton({ onOpen, canComplete, disabled, className }: OnHoldButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="lg"
        variant="secondary"
        className={className}
        disabled={disabled}
        onClick={() => {
          setOpen(true);
        }}
      >
        On hold
      </Button>
      {open && (
        <OnHoldSheet
          canComplete={canComplete}
          onClose={() => {
            setOpen(false);
          }}
          onOpen={(order) => {
            setOpen(false);
            onOpen(order);
          }}
        />
      )}
    </>
  );
}
