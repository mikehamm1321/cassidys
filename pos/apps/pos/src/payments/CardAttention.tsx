import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@cassidys/ui';
import {
  CARD_ATTENTION_LIMIT,
  CARD_ATTENTION_WAIT_MS,
  type CardAttentionItem,
} from '@cassidys/contracts';
import {
  describeError,
  getCardAttention,
  getCardRefundAttention,
  type CardAttention as Attention,
  type CardRefundStatus,
} from '../api';
import { money } from '../order/menuView';

const WAIT_MINUTES = Math.round(CARD_ATTENTION_WAIT_MS / 60_000);

const orderName = (item: CardAttentionItem) =>
  item.displayNumber === null ? 'the order' : `order #${String(item.displayNumber)}`;

const REASON: Readonly<
  Record<CardAttentionItem['reason'], { title: string; help: (item: CardAttentionItem) => string }>
> = {
  EXCEPTION: {
    title: 'Needs a manager',
    help: () =>
      'The hub could not confirm this payment automatically. Do not charge the card again and do not take cash for it; check the payment in the Stripe Dashboard.',
  },
  READER_HELD: {
    title: 'Reader not released',
    help: () =>
      'This payment is finished, but the hub has not released the reader yet. New card payments wait until it does; the hub keeps checking.',
  },
  WAITING_LONG: {
    title: 'Waiting a long time',
    help: (item) =>
      `Still open after ${String(WAIT_MINUTES)} minutes. Open ${orderName(item)} from Orders (F9) and finish or cancel the card payment.`,
  },
  OPEN: {
    title: 'In progress',
    help: () => 'A cashier is taking this card payment now.',
  },
};

/** What the hub could not confirm, in words a manager can look up in Stripe. */
const EXCEPTION: Readonly<Record<NonNullable<CardAttentionItem['status']['exception']>, string>> = {
  RECONCILE_REQUIRED: 'Stripe did not answer in time; reconcile this payment.',
  CONFLICTING_RECEIPTS: 'Stripe gave two different answers for one step.',
  CAPTURE_NOT_APPLIED: 'Stripe captured the card, but the order is not marked paid yet.',
};

const PHASE: Readonly<Record<CardAttentionItem['status']['phase'], string>> = {
  CREATING: 'starting',
  PRESENTING: 'sending to the reader',
  WAITING: 'waiting for the card',
  IDLE: 'reader finished, checking',
  DECLINED: 'declined',
  READER_UNAVAILABLE: 'reader not responding',
  AUTHORIZED: 'approved, finishing',
  CANCELLING: 'cancelling',
  CAPTURED: 'paid',
  CANCELLED: 'cancelled',
};

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** A card refund still open or failed today (M6-T09), in a manager's words. */
function refundText(refund: CardRefundStatus): { title: string; help: string } {
  if (refund.moneyReturned && refund.state !== 'SUCCEEDED')
    return {
      title: 'Refund made, not recorded',
      help: 'Stripe already returned this money to the card, but the hub could not record it. Never refund it again. Tell the owner: the books still need it (the hub log has the reason).',
    };
  if (refund.needsReview && refund.state !== 'FAILED')
    return {
      title: 'Refund needs a manager',
      help: 'The hub could not settle this refund by itself. Do not refund it again and do not give cash: find it in the Stripe Dashboard (Payments, the order’s payment, Refunds).',
    };
  switch (refund.state) {
    case 'REQUESTED':
      return {
        title: 'Refund sending',
        help: 'The hub is sending this refund to Stripe and keeps retrying with the same request; it cannot be sent twice.',
      };
    case 'PENDING':
      return {
        title: 'Refund processing',
        help: 'Stripe has the refund and has not finished it. The hub checks it until it does.',
      };
    default:
      return {
        title: 'Refund failed',
        help:
          refund.failure === 'REFUSED'
            ? 'Stripe refused it (already refunded, disputed or more than is left). Nothing was refunded; check the payment in the Stripe Dashboard.'
            : refund.failure === 'NOT_CREATED'
              ? 'It never reached Stripe. Nothing was refunded; it can be asked for again on the order.'
              : 'Stripe reported it failed. Nothing was refunded; check the payment in the Stripe Dashboard.',
      };
  }
}

/**
 * Card payments open or needing a manager (M6-T10a). Read-only: it explains each
 * listed payment and where to act; it never changes a payment. Refreshes every 10 s.
 */
export function CardAttention({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<Attention | null>(null);
  const [refunds, setRefunds] = useState<CardRefundStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const pending = useRef(false);

  const refresh = useCallback(async (byHand = false) => {
    if (pending.current) return;
    pending.current = true;
    // Only a refresh the manager asked for shows a spinner (no flicker every 10 s).
    if (byHand) setManual(true);
    try {
      // Refunds are their own read: one failing never hides the card payments.
      const [payments, open] = await Promise.all([
        getCardAttention(),
        getCardRefundAttention().catch(() => null),
      ]);
      setData(payments);
      if (open !== null) setRefunds(open);
      setError(null);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      pending.current = false;
      setManual(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 10_000);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);

  return (
    <section className="pos-card-attention" aria-labelledby="card-attention-title">
      <div className="pos-print-actions">
        <h1 id="card-attention-title" className="pos-title">
          Card payments
        </h1>
        <Button
          variant="secondary"
          loading={manual}
          onClick={() => {
            void refresh(true);
          }}
        >
          Refresh
        </Button>
        <Button variant="secondary" onClick={onBack}>
          Back
        </Button>
      </div>
      {error !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {error}
        </p>
      )}
      {data !== null && data.unreadable > 0 && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {data.unreadable === 1
            ? 'One card payment could not be read; the hub log has the details.'
            : `${String(data.unreadable)} card payments could not be read; the hub log has the details.`}
        </p>
      )}
      {data !== null && data.items.length === 0 && refunds.length === 0 && (
        <p className="pos-muted" role="status">
          No card payments or refunds are open or need attention.
        </p>
      )}
      {refunds.length > 0 && (
        <ul className="pos-card-attention-list" aria-label="Card refunds open or failed today">
          {refunds.map((refund) => {
            const text = refundText(refund);
            return (
              <li
                key={refund.refundId}
                className={`pos-card-attention-item pos-card-attention-${
                  refund.needsReview || refund.state === 'FAILED' ? 'exception' : 'waiting_long'
                }`}
              >
                <h2>
                  {text.title} ·{' '}
                  {refund.displayNumber === null
                    ? 'the order'
                    : `order #${String(refund.displayNumber)}`}{' '}
                  · {money(refund.amountCents)}
                </h2>
                <p>
                  Asked {time(refund.requestedAt)} by {refund.requestedBy.name}
                  {refund.approvedBy.employeeId !== refund.requestedBy.employeeId
                    ? `, approved by ${refund.approvedBy.name}`
                    : ''}
                </p>
                <p>{text.help}</p>
              </li>
            );
          })}
        </ul>
      )}
      {data !== null && data.items.length > 0 && (
        <ul
          className="pos-card-attention-list"
          aria-label="Card payments open or needing attention"
        >
          {data.items.map((item) => {
            const reason = REASON[item.reason];
            return (
              <li
                key={item.status.attemptId}
                className={`pos-card-attention-item pos-card-attention-${item.reason.toLowerCase()}`}
              >
                <h2>
                  {reason.title} · {orderName(item)} ·{' '}
                  {money(item.status.baseCents + item.status.tipCents)}
                </h2>
                <p>
                  Started {time(item.openedAt)} · {PHASE[item.status.phase]}
                  {item.status.presentations > 1
                    ? ` · presented ${String(item.status.presentations)} times`
                    : ''}
                </p>
                {item.status.exception !== null && (
                  <p>
                    <strong>{EXCEPTION[item.status.exception]}</strong>
                  </p>
                )}
                <p>{reason.help(item)}</p>
              </li>
            );
          })}
        </ul>
      )}
      {data?.truncated === true && (
        <p className="pos-muted">
          Showing the {String(CARD_ATTENTION_LIMIT)} most urgent; resolve these to see the rest.
        </p>
      )}
    </section>
  );
}
