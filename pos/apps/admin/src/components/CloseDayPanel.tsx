import { useRef, useState } from 'react';
import type {
  BusinessDayClose,
  BusinessDayReview,
  CloseBusinessDayRequest,
} from '@cassidys/contracts';
import { closeBusinessDay } from '../api/daily-close';
import { ApiError } from '../api/menu-admin';
import { describeError } from '../state/useMenuEditor';
import { dollars } from '../model/money';
import { formatBusinessDate } from '../model/shop-time';
import { useUnsavedWork } from '../state/unsaved';

/** Keep uncertain intent independent of a refreshed report; retry the exact accepted command. */
export function CloseDayPanel({
  view,
  valid,
  canClose,
  onLock,
  onClosed,
  onRefresh,
  onDenied,
}: {
  view: BusinessDayReview | undefined;
  valid: boolean;
  canClose: boolean;
  onLock: (locked: boolean) => void;
  onClosed: (result: BusinessDayClose) => Promise<void>;
  onDenied: (message: string) => void;
  onRefresh: () => void;
}) {
  const [reviewed, setReviewed] = useState<BusinessDayReview>();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState<{ key: string; command: CloseBusinessDayRequest }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string>(),
    [refused, setRefused] = useState(false);
  const running = useRef(false);
  // There is nothing to type here (no counted amounts: Q-40), but a ticked confirmation and,
  // above all, a close whose answer never came (its retry key lives only here) are lost by
  // leaving, so they join the shared question.
  useUnsavedWork(
    reviewed !== undefined && (confirmed || pending !== undefined)
      ? `the daily close for ${formatBusinessDate(reviewed.report.businessDate)}`
      : undefined,
  );
  function reset() {
    setReviewed(undefined);
    setPending(undefined);
    setConfirmed(false);
    setError(undefined);
    setRefused(false);
    onLock(false);
  }
  async function send() {
    if (running.current || !canClose || refused || (!pending && (!reviewed || !confirmed))) return;
    const attempt =
      pending ??
      (reviewed
        ? {
            key: crypto.randomUUID(),
            command: {
              businessDate: reviewed.report.businessDate,
              reviewToken: reviewed.reviewToken,
            },
          }
        : undefined);
    if (!attempt) return;
    running.current = true;
    setBusy(true);
    setPending(attempt);
    setError(undefined);
    try {
      const result = await closeBusinessDay(attempt.command, attempt.key);
      await onClosed(result);
      reset();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403].includes(cause.status)) {
        onDenied(cause.message);
        return;
      }
      const known =
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        !cause.retryable &&
        cause.code !== 'IDEMPOTENCY_IN_PROGRESS';
      setRefused(known);
      setError(
        `${describeError(cause)}. ${known ? 'Review the day again before another close.' : 'The result is uncertain. Retry this same close to confirm it.'}`,
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  if (reviewed)
    return (
      <section className="reports-section" aria-label="Confirm daily close">
        <h3>Close {reviewed.report.businessDate}</h3>
        <p>
          Recorded payments: {dollars(reviewed.report.totals.tenders.shopNetCents)}. Check Cash,
          Credit and Online above.
        </p>
        <p>
          Closing saves these totals permanently. If this is the current day, new orders, payments
          and No sale are blocked until the next business day. This does not settle the card
          terminal or count the register.
        </p>
        <label className="field">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={pending !== undefined}
            onChange={(e) => {
              setConfirmed(e.target.checked);
            }}
          />{' '}
          I reviewed the totals and unfinished work.
        </label>
        {error && (
          <p role="alert" className="banner banner-error">
            {error}
          </p>
        )}
        <div className="reports-range">
          {!refused && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !canClose || (!pending && !confirmed)}
              onClick={() => {
                void send();
              }}
            >
              {busy ? 'Closing…' : pending ? 'Retry this close' : 'Confirm and close day'}
            </button>
          )}
          {pending === undefined && (
            <button type="button" className="btn" onClick={reset}>
              Cancel close
            </button>
          )}
          {refused && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                reset();
                onRefresh();
              }}
            >
              Review again
            </button>
          )}
        </div>
      </section>
    );
  if (!view || !valid) return null;
  if (view.close)
    return (
      <section className="reports-section">
        <h3>Day closed</h3>
        <p>
          Saved by {view.close.employeeName} ·{' '}
          {new Date(view.close.closedAt).toLocaleString('en-US', {
            timeZone: view.report.timeZone,
          })}{' '}
          ({view.report.timeZone}). These totals are frozen.
        </p>
      </section>
    );
  return (
    <section className="reports-section" aria-label="Close readiness">
      <h3>Before closing</h3>
      {view.readiness.ready ? (
        <p>No unfinished work blocks this day.</p>
      ) : (
        <ul>
          {view.readiness.openOrders > 0 && <li>{view.readiness.openOrders} unfinished orders</li>}
          {view.readiness.pendingPayments > 0 && (
            <li>{view.readiness.pendingPayments} pending payments</li>
          )}
          {view.readiness.pendingRefunds > 0 && (
            <li>{view.readiness.pendingRefunds} pending refunds</li>
          )}
          {view.readiness.unsettledDrivers > 0 && (
            <li>{view.readiness.unsettledDrivers} unsettled drivers</li>
          )}
        </ul>
      )}
      <p>
        Finish due orders, resolve pending card operations, and settle driver cash before closing.
        Orders scheduled for later days and drafts do not block close.
      </p>
      {(view.readiness.cancelledWithPayments ?? []).length > 0 && (
        <div role="alert" className="reports-warning">
          <p>
            <strong>Cancelled orders that still hold money.</strong> If the money went back to the
            customer, record it (Orders, the order, Payments, Undo, money returned), or the cash in
            the drawer will be short against this report. This does not stop the close.
          </p>
          <ul>
            {(view.readiness.cancelledWithPayments ?? []).map((held) => (
              <li key={held.orderId}>
                {held.displayNumber === null ? 'An order' : `Order #${String(held.displayNumber)}`}:{' '}
                {dollars(held.heldCents)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {canClose && (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!view.readiness.ready}
          onClick={() => {
            setReviewed(view);
            onLock(true);
          }}
        >
          Close day
        </button>
      )}
    </section>
  );
}
