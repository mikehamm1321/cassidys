import { useEffect, useRef, useState } from 'react';
import type {
  CustomerOrderHistory,
  OrderEditEvent,
  QuoteOk,
  RepeatPreview,
} from '@cassidys/contracts';
import { orderLabel } from '@cassidys/domain';
import { Button, Sheet } from '@cassidys/ui';
import { describeError } from '../api';
import { getCustomerOrders, getRepeatPreview } from '../api/order-history';
import { staffToken } from '../api/session';
import { money } from '../order/menuView';
import { shopTimeZone } from '../shell/shopTime';
import type { LocalOrder } from '../outbox/types';

interface Props {
  order: LocalOrder;
  onConfirm: (event: OrderEditEvent) => Promise<boolean>;
  onClose: () => void;
}
type HistoryOrder = CustomerOrderHistory['orders'][number];
/** "#57", or before an order taken ahead has its number (Q-79): "Sat 6:00 PM". */
const historyLabel = (o: HistoryOrder) =>
  orderLabel(
    { displayNumber: o.displayNumber, scheduledAt: o.scheduledAt },
    { timeZone: shopTimeZone() },
  );
/** "Order #57 · 2026-11-19", or "Order for Sat Nov 21, 6:00 PM" before it has a number. */
const historyTitle = (o: HistoryOrder) =>
  o.displayNumber === null
    ? orderLabel(
        { displayNumber: null, scheduledAt: o.scheduledAt },
        { timeZone: shopTimeZone() },
        { long: true },
      )
    : `Order ${historyLabel(o)}${o.businessDate === null ? '' : ` · ${o.businessDate}`}`;
const changed = (cents: number) => `${cents > 0 ? '+' : ''}${money(cents)}`;
function QuoteSummary({ quote, title }: { quote: QuoteOk; title: string }) {
  return (
    <section className="pos-customer-card" aria-label={title}>
      <h3>{title}</h3>
      <dl className="pos-history-totals">
        <dt>Items</dt>
        <dd>{money(quote.subtotalCents)}</dd>
        <dt>Discounts</dt>
        <dd>{money(quote.discountCents)}</dd>
        <dt>Fees</dt>
        <dd>{money(quote.feeCents)}</dd>
        <dt>Tax</dt>
        <dd>{money(quote.taxCents)}</dd>
        <dt>
          <strong>Total</strong>
        </dt>
        <dd>
          <strong>{money(quote.totalCents)}</strong>
        </dd>
      </dl>
      {[...quote.adjustments, ...quote.fees].map((value, i) => (
        <small key={i}>
          {value.label}: {money(value.cents)}
        </small>
      ))}
      {quote.complimentary
        .filter((value) => value.quantity > 0)
        .map((value) => (
          <small key={value.ruleId}>
            Included: {value.quantity} × {value.label}
          </small>
        ))}
    </section>
  );
}

export function OrderHistorySheet({ order, onConfirm, onClose }: Props) {
  const customerId = order.snapshot?.customer?.customerId;
  const [history, setHistory] = useState<CustomerOrderHistory>();
  const [preview, setPreview] = useState<RepeatPreview>();
  const [sourceId, setSourceId] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const lock = useRef(false);
  const requestId = useRef(0);
  const controller = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);
  const session = useRef(staffToken());
  const identity = `${order.id}:${customerId ?? ''}:${order.nextExpectedRevision}:${order.queued}`;
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const active = (id: number, target: string) =>
    mounted.current &&
    id === requestId.current &&
    target === currentIdentity.current &&
    staffToken() === session.current;
  const canRepeat =
    order.queued === 0 &&
    !order.customerSelectionPending &&
    order.snapshot?.fulfillmentStatus === 'DRAFT' &&
    order.cart.lines.length === 0 &&
    order.cart.couponCodes.length === 0 &&
    !order.cart.manualDiscount &&
    order.cart.declinedComplimentary.length === 0;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    controller.current?.abort();
    requestId.current++;
    lock.current = false;
    setBusy(false);
    setPreview(undefined);
    setSourceId(undefined);
    setError('');
  }, [identity]);

  async function run(work: (signal: AbortSignal, valid: () => boolean) => Promise<void>) {
    if (lock.current || !mounted.current || staffToken() !== session.current) return;
    lock.current = true;
    const id = ++requestId.current,
      target = identity;
    controller.current?.abort();
    controller.current = new AbortController();
    setBusy(true);
    setError('');
    try {
      await work(controller.current.signal, () => active(id, target));
    } catch (e) {
      if (active(id, target)) setError(describeError(e));
    } finally {
      if (active(id, target)) {
        lock.current = false;
        setBusy(false);
      }
    }
  }
  async function load(more = false) {
    if (!customerId) return;
    await run(async (signal, valid) => {
      const page = await getCustomerOrders(
        customerId,
        more ? history?.nextCursor : undefined,
        signal,
      );
      if (!valid()) return;
      setHistory((previous) => ({
        ...page,
        orders:
          more && previous
            ? [
                ...previous.orders,
                ...page.orders.filter(
                  (value) => !previous.orders.some((old) => old.id === value.id),
                ),
              ]
            : page.orders,
      }));
    });
  }
  useEffect(() => {
    setHistory(undefined);
    void load();
    // Requests are scoped to the current attached customer, draft revision and staff session.
  }, [identity, retry]);

  async function review(id: string) {
    if (!canRepeat) return;
    setSourceId(id);
    setPreview(undefined);
    await run(async (signal, valid) => {
      const result = await getRepeatPreview(
        order.id,
        { expectedRevision: order.nextExpectedRevision, sourceOrderId: id },
        signal,
      );
      if (
        valid() &&
        result.targetOrderId === order.id &&
        result.targetRevision === order.nextExpectedRevision
      )
        setPreview(result);
    });
  }
  async function confirm() {
    if (!canRepeat || !preview?.quote.ok || preview.targetRevision !== order.nextExpectedRevision)
      return;
    await run(async (_signal, valid) => {
      const accepted = await onConfirm({
        type: 'PreviousOrderRepeated',
        sourceOrderId: preview.sourceOrderId,
        sourceRevision: preview.sourceRevision,
        menuVersionId: preview.menuVersionId,
        previewHash: preview.previewHash,
        cart: preview.cart,
      });
      if (!valid()) return;
      if (accepted) onClose();
      else {
        setPreview(undefined);
        setError('The repeat was not applied. Review current prices again.');
      }
    });
  }
  const latest = history?.orders.find(
    (value) => value.fulfillmentStatus !== 'CANCELLED' && value.lines.length > 0,
  );
  return (
    <Sheet
      open
      title={`Order history · ${order.snapshot?.customer?.name ?? 'Customer'}`}
      size="lg"
      onClose={() => {
        if (!busy) onClose();
      }}
      actions={
        preview?.quote.ok && canRepeat && preview.targetRevision === order.nextExpectedRevision ? (
          <Button
            disabled={busy}
            onClick={() => {
              void confirm();
            }}
          >
            Confirm repeat
          </Button>
        ) : undefined
      }
    >
      <div className="pos-customer pos-order-history">
        {busy && <p role="status">Loading from the hub…</p>}
        {error && <p role="alert">{error}</p>}
        {!canRepeat && (
          <p>Use an empty draft with all changes confirmed by the hub to repeat an order.</p>
        )}
        {!history && !busy && (
          <Button
            onClick={() => {
              setRetry((value) => value + 1);
            }}
          >
            Retry history
          </Button>
        )}
        {sourceId && !preview && !busy && (
          <Button
            disabled={!canRepeat}
            onClick={() => {
              void review(sourceId);
            }}
          >
            Review again
          </Button>
        )}
        {preview && (
          <section className="pos-customer" aria-label="Repeat comparison">
            <h2>Review repeat</h2>
            <p>
              The new order keeps its selected contact, order type and time. Check the meal and
              notes before confirming.
            </p>
            <div className="pos-history-comparison">
              <QuoteSummary title="Previous order" quote={preview.previousQuote} />
              {preview.quote.ok ? (
                <QuoteSummary title="Current order" quote={preview.quote} />
              ) : (
                <section className="pos-customer-card">
                  <h3>Cannot repeat yet</h3>
                  {preview.quote.errors.map((value, i) => (
                    <p role="alert" key={i}>
                      {value.message}
                      {value.suggestions.length > 0 ? ` — ${value.suggestions.join('; ')}` : ''}
                    </p>
                  ))}
                </section>
              )}
            </div>
            {preview.totalChangeCents !== null && (
              <strong>Total change: {changed(preview.totalChangeCents)}</strong>
            )}
            <p>Item prices below include discounts, before tax.</p>
            <ol className="pos-customer-results">
              {preview.cart.lines.map((line, i) => {
                const priced = preview.quote.ok
                  ? preview.quote.lines[i]
                  : preview.previousQuote.lines[i];
                const difference = preview.lineChanges.find(
                  (value) => value.lineId === line.lineId,
                );
                return (
                  <li className="pos-customer-card" key={line.lineId ?? i}>
                    <strong>
                      {line.quantity} ×{' '}
                      {priced ? priced.kitchen.name : `${line.variantId} ${line.itemId}`}
                    </strong>
                    {priced?.kitchen.modifiers.map((value, index) => (
                      <small key={index}>
                        {value.action.toLowerCase()} {value.label} ({value.portion.toLowerCase()})
                      </small>
                    ))}
                    {line.note && <p className="pos-customer-notes">{line.note}</p>}
                    {difference && (
                      <small>
                        Previous {money(difference.previousCents)} → Current{' '}
                        {difference.currentCents === null
                          ? 'Unavailable'
                          : money(difference.currentCents)}
                        {difference.changeCents === null
                          ? ''
                          : ` (${changed(difference.changeCents)})`}
                      </small>
                    )}
                  </li>
                );
              })}
            </ol>
            {preview.notices.map((notice, i) => (
              <p key={i}>{notice}</p>
            ))}
            {preview.quote.ok &&
              preview.quote.warnings.map((warning, i) => (
                <p role="status" key={i}>
                  {warning}
                </p>
              ))}
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                setSourceId(undefined);
              }}
            >
              Back to history
            </Button>
          </section>
        )}
        {!preview && history && (
          <>
            {history.orders.length === 0 && <p>No submitted orders for this customer yet.</p>}
            {latest && (
              <Button
                disabled={!canRepeat || busy}
                onClick={() => {
                  void review(latest.id);
                }}
              >
                Repeat last order
              </Button>
            )}
            <ol className="pos-customer-results">
              {history.orders.map((value) => (
                <li className="pos-customer-card" key={value.id}>
                  <strong>{historyTitle(value)}</strong>
                  <p>
                    {value.fulfillmentType.toLowerCase()} ·{' '}
                    {value.fulfillmentStatus === 'CANCELLED'
                      ? 'Canceled'
                      : value.fulfillmentStatus.toLowerCase().replaceAll('_', ' ')}{' '}
                    · {money(value.totalCents)}
                  </p>
                  {value.lines.map((line, i) => (
                    <small key={i}>
                      {line.quantity} × {line.variant} {line.name}
                    </small>
                  ))}
                  {value.fulfillmentStatus !== 'CANCELLED' && value.lines.length > 0 && (
                    <Button
                      variant="secondary"
                      disabled={!canRepeat || busy}
                      onClick={() => {
                        void review(value.id);
                      }}
                    >
                      Review order {value.displayNumber ?? historyLabel(value)}
                    </Button>
                  )}
                </li>
              ))}
            </ol>
            {history.nextCursor && (
              <Button
                disabled={busy}
                onClick={() => {
                  void load(true);
                }}
              >
                Load older orders
              </Button>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
