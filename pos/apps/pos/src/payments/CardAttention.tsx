import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@cassidys/ui';
import {
  CARD_ATTENTION_LIMIT,
  CARD_ATTENTION_WAIT_MS,
  type CardAttentionItem,
} from '@cassidys/contracts';
import {
  cancelCardCheckout,
  describeError,
  getCardAttention,
  getCardRefundAttention,
  reconcileCardCheckout,
  reconcileCardRefund,
  releaseCardReader,
  type CardAttention as Attention,
  type CardCheckResult,
  type CardRefundStatus,
  type CheckoutStatus,
  type ReaderReleaseResult,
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
      'The hub could not confirm this payment automatically. Do not charge the card again and do not take cash for it. Press Check with Stripe: the hub asks Stripe now and records what it finds.',
  },
  READER_HELD: {
    title: 'Reader not released',
    help: () =>
      'This payment is finished, but the hub has not released the reader yet. New card payments wait until it does; the hub keeps checking. If it stays here and the reader shows no payment, press Release reader.',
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
  READER_BUSY: 'waiting for the reader',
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

/** What the hub did after a manager asked it to check a payment with Stripe (M6-T10b). */
function checkText(result: CardCheckResult): string {
  const { provider, status } = result;
  if (status.state === 'CAPTURED')
    return 'Stripe says this card payment went through. It is recorded on the order now.';
  if (provider === 'CAPTURED')
    return 'Stripe says this card payment went through, but the hub could not record it on the order. Do not charge the card again; tell the owner.';
  if (status.state === 'CANCELLED')
    return provider === null
      ? 'this card payment never reached the card company and is cancelled. Nothing was charged.'
      : 'Stripe says this card payment was cancelled. Nothing was charged.';
  if (status.phase === 'READER_BUSY')
    return 'this card payment has not started. It waits for the card reader, which another payment is using. Nothing was charged.';
  if (provider === null)
    return 'Stripe did not answer. Nothing was changed; try again in a minute.';
  return 'Stripe says no card has paid this yet. Cancel the payment here before taking another payment for it.';
}

function cancelText(status: CheckoutStatus): string {
  if (status.state === 'CANCELLED') return 'card payment cancelled. Nothing was charged.';
  if (status.state === 'CAPTURED')
    return 'the card had already been approved. The payment stands and is recorded on the order.';
  return 'the cancel is on its way and the hub is finishing it. Check again in a minute.';
}

const RELEASE_TEXT: Readonly<Record<ReaderReleaseResult['reason'], string>> = {
  RELEASED: 'reader released. Card payments can use it again.',
  NOT_HELD: 'reader released. Card payments can use it again.',
  PAYMENT_OPEN:
    'not released. This payment is still open: check it with Stripe or cancel it first.',
  READER_NOT_IDLE:
    'not released. The reader is busy or not answering: make sure it is on and shows no payment, then try again.',
  CANCEL_IN_FLIGHT:
    'not released yet. A cancel sent to the reader may still arrive. The hub has stopped sending it; try again in ten minutes.',
  PROVIDER_UNREACHABLE: 'not released. Stripe did not answer; try again in a minute.',
  CONFIGURATION_REQUIRED:
    'not released. This hub is not set up for the reader that took this payment.',
};

/** The hub says when a reader cancel can no longer arrive; shown rounded up to the minute. */
function releaseText(result: ReaderReleaseResult): string {
  if (result.reason !== 'CANCEL_IN_FLIGHT' || result.retryAt === null)
    return RELEASE_TEXT[result.reason];
  const at = new Date(Math.ceil(Date.parse(result.retryAt) / 60_000) * 60_000);
  return `not released yet. A cancel sent to the reader may still arrive. The hub has stopped sending it; press Release reader again after ${time(at.toISOString())}.`;
}

function refundCheckText(refund: CardRefundStatus): string {
  const amount = money(refund.amountCents);
  if (refund.state === 'SUCCEEDED') return `refunded ${amount} to the card. It is recorded now.`;
  if (refund.moneyReturned)
    return `the card company returned ${amount}, but the hub still could not record it. Never refund it again; tell the owner.`;
  if (refund.state === 'FAILED' || refund.state === 'CANCELLED')
    return 'nothing was refunded. The reason is in the list below.';
  return 'still on its way to the card company. The hub keeps finishing it; do not refund it again.';
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Card payments and refunds open or needing a manager (M6-T10a), with the manager's tools
 * for a stuck one (M6-T10b): ask Stripe now, cancel, release a reader a finished payment
 * still holds, check a refund now. Every tool asks the hub to look and act on what it finds;
 * nothing is ever marked paid or cancelled by hand. Refreshes every 10 s.
 */
export function CardAttention({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<Attention | null>(null);
  const [refunds, setRefunds] = useState<CardRefundStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const pending = useRef(false);
  /** The payment or refund a tool is running on (one at a time). */
  const [acting, setActing] = useState<string | null>(null);
  /** Cancel and release ask first. */
  const [confirm, setConfirm] = useState<{ id: string; kind: 'cancel' | 'release' } | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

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

  /** Run one tool: say what the hub answered, or that nothing changed; then read the list again. */
  const act = async (id: string, label: string, work: () => Promise<string>) => {
    if (acting !== null) return;
    setActing(id);
    setConfirm(null);
    try {
      setNotice({ tone: 'info', text: `${label}: ${await work()}` });
    } catch (cause) {
      setNotice({
        tone: 'error',
        text: `${label}: nothing was changed. ${describeError(cause)}`,
      });
    } finally {
      setActing(null);
      void refresh();
    }
  };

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
      {notice !== null && (
        <p className={`pos-banner pos-banner-${notice.tone}`} role="status" aria-live="polite">
          {notice.text}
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
                {refund.state !== 'FAILED' && (
                  <div className="pos-card-attention-tools">
                    <Button
                      variant="secondary"
                      loading={acting === refund.refundId}
                      disabled={acting !== null}
                      onClick={() => {
                        void act(
                          refund.refundId,
                          refund.displayNumber === null
                            ? 'The order'
                            : `Order #${String(refund.displayNumber)}`,
                          async () => refundCheckText(await reconcileCardRefund(refund.refundId)),
                        );
                      }}
                    >
                      Check now
                    </Button>
                  </div>
                )}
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
            const id = item.status.attemptId;
            const label = capital(orderName(item));
            const asking = confirm?.id === id ? confirm.kind : null;
            // A reader is released only for a payment that is finished, here or at Stripe.
            const canRelease =
              item.status.readerHeld &&
              (item.status.state !== 'RESERVED' || item.status.phase === 'CAPTURED');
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
                {asking === null ? (
                  <div className="pos-card-attention-tools">
                    <Button
                      variant="secondary"
                      loading={acting === id}
                      disabled={acting !== null}
                      onClick={() => {
                        void act(id, label, async () => checkText(await reconcileCardCheckout(id)));
                      }}
                    >
                      Check with Stripe
                    </Button>
                    {item.status.canCancel && (
                      <Button
                        variant="danger"
                        disabled={acting !== null}
                        onClick={() => {
                          setConfirm({ id, kind: 'cancel' });
                        }}
                      >
                        Cancel payment
                      </Button>
                    )}
                    {canRelease && (
                      <Button
                        variant="secondary"
                        disabled={acting !== null}
                        onClick={() => {
                          setConfirm({ id, kind: 'release' });
                        }}
                      >
                        Release reader
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="pos-card-attention-tools" role="group" aria-label="Confirm">
                    <p className="pos-banner pos-banner-warning">
                      {asking === 'cancel'
                        ? 'Cancel this card payment? The hub asks Stripe first. If the card was already approved, the payment stands and nothing is cancelled.'
                        : 'Release the reader from this payment? Only release it when the reader shows no payment. The hub checks the reader first and refuses if it is busy.'}
                    </p>
                    <Button
                      variant="danger"
                      disabled={acting !== null}
                      onClick={() => {
                        void act(
                          id,
                          label,
                          asking === 'cancel'
                            ? async () => cancelText(await cancelCardCheckout(id))
                            : async () => releaseText(await releaseCardReader(id)),
                        );
                      }}
                    >
                      {asking === 'cancel' ? 'Yes, cancel it' : 'Yes, release it'}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setConfirm(null);
                      }}
                    >
                      Keep it
                    </Button>
                  </div>
                )}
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
