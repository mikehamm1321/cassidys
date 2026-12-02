import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import {
  ApiError,
  cancelCardCheckout,
  describeError,
  getCardCheckout,
  orderCardCheckouts,
  retryCardCheckout,
  startCardCheckout,
  type CheckoutStatus,
} from '../api';
import { newOrderId } from '../sync/localOrder';
import { money } from './menuView';
import { isPaid, isStale } from './cardStatus';

export interface CardPaymentSheetProps {
  orderId: string;
  /** The hub revision the cashier is looking at; the hub refuses a stale one. */
  revision: number;
  /**
   * Set when the sheet may only resume (or cancel) an open card payment, never start one:
   * the text says why (changes still waiting for the hub, or it was opened by a refused
   * edit). Absent: start a payment when none is open.
   */
  noStart?: string | undefined;
  /** How often to ask the hub for the payment's status. */
  pollMs?: number | undefined;
  /** False keeps a stray tap on the dimmed screen from closing the sheet. */
  dismissOnBackdrop?: boolean | undefined;
  /** The hub booked the payment; the caller reloads the order. */
  onPaid: (status: CheckoutStatus) => void;
  onClose: () => void;
}

const PHASE_TEXT: Readonly<Record<CheckoutStatus['phase'], string>> = {
  CREATING: 'Starting the card reader…',
  READER_BUSY:
    'The card reader is busy with another payment. This one starts when the reader is free. To take cash instead, cancel the card payment.',
  PRESENTING: 'Sending the amount to the card reader…',
  WAITING: 'Ask the customer to tap, insert or swipe their card on the reader.',
  IDLE: 'The reader finished. Checking the payment with the hub…',
  DECLINED:
    'Card declined. Ask for another card and press Present again, or cancel the card payment to take cash.',
  READER_UNAVAILABLE: 'The card reader is not responding. Check that it is on and online.',
  AUTHORIZED: 'Approved. Finishing the payment…',
  CANCELLING: 'Cancelling the card payment…',
  CAPTURED: 'Paid.',
  CANCELLED: 'Card payment cancelled. Nothing was charged.',
};

const EXCEPTION_TEXT =
  'The hub could not confirm this payment automatically. Do not charge the card again and do not take cash; ask a manager.';

/**
 * The hub never answered. This terminal cannot know whether a card payment is open (an
 * earlier sheet or another terminal may have started one, and the hub drives the reader
 * on its own connection), so it never says "take cash" here.
 */
const HUB_AWAY_UNKNOWN =
  'Cannot reach the hub, so a card payment cannot start. If the card reader shows an amount, do not take cash: wait for the hub or ask a manager.';
const CARDS_OFF = 'Card payments are not set up on this hub. Take cash instead.';
/** Card payments were switched off on the hub while this payment was open. */
const CARDS_OFF_WHILE_OPEN =
  'Card payments were turned off on the hub while this payment was open. Do not take cash; ask a manager.';
/** A start may have reached the hub: the reader could still be asking for the card. */
const MAYBE_LIVE =
  'Cannot reach the hub. The reader may still be asking for the card, so do not take cash yet. Checking again…';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** The hub did not answer, or answered "try again later". */
const away = (error: unknown) =>
  error instanceof ApiError &&
  (error.status === 0 || (error.status >= 500 && error.code !== 'CARD_PAYMENTS_OFF'));

/**
 * Card payment for one order (M6-T05b). Opening it resumes this order's open card
 * payment or starts one; the hub decides the amount (the balance due) and drives the
 * reader. The cashier sees the reader's phase and only the actions the hub allows:
 * present the same card payment again after a decline, or cancel. Closing the sheet
 * does not stop a payment: the hub keeps recovering it, and reopening resumes it.
 *
 * One sequential loop per open sheet talks to the hub, so polls never overlap. Once a
 * start was sent the sheet never says "take cash": the hub may have the payment on the
 * reader, and a lost start reply is retried with the same attempt id (the hub answers
 * an existing attempt as it stands).
 */
export function CardPaymentSheet({
  orderId,
  revision,
  noStart,
  pollMs = 1_000,
  dismissOnBackdrop = true,
  onPaid,
  onClose,
}: CardPaymentSheetProps) {
  const [status, setStatus] = useState<CheckoutStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The hub refused a staff action; kept until the payment changes or staff act again. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const latest = useRef<CheckoutStatus | null>(null);
  const paid = useRef(false);
  const started = useRef(false);
  const mounted = useRef(false);
  const onPaidRef = useRef(onPaid);
  useEffect(() => {
    onPaidRef.current = onPaid;
  }, [onPaid]);

  // Mounted flag that survives React's development double effects (StrictMode).
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const show = useCallback((next: CheckoutStatus) => {
    if (!mounted.current || isStale(latest.current, next)) return;
    const before = latest.current;
    if (before?.phase !== next.phase || before.state !== next.state) setRefusal(null);
    latest.current = next;
    setStatus(next);
    setProblem(null);
    if (isPaid(next) && !paid.current) {
      paid.current = true;
      onPaidRef.current(next);
    }
  }, []);
  const fail = useCallback((message: string) => {
    if (mounted.current) setProblem(message);
  }, []);

  // Resume or start, then follow the payment: exactly once per open sheet.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const open = async () =>
      (await orderCardCheckouts(orderId)).find((c) => c.state === 'RESERVED');
    void (async () => {
      // The attempt this sheet follows, and whether this terminal has asked for it.
      let attemptId: string | undefined;
      let sent = false;
      let first = true;
      // A ref read through a function: closing the sheet ends the loop between awaits.
      const alive = () => mounted.current;
      while (alive()) {
        if (!first) await sleep(pollMs);
        first = false;
        if (!alive()) return;
        try {
          if (attemptId === undefined) {
            const existing = await open();
            if (existing) {
              attemptId = existing.attemptId;
              show(existing);
              continue;
            }
            if (noStart !== undefined) {
              fail(noStart);
              return;
            }
            attemptId = newOrderId();
          }
          const current = latest.current;
          if (current?.attemptId !== attemptId) {
            // Not answered yet: (re)send the start with the same attempt id.
            sent = true;
            const answered = await startCardCheckout(attemptId, orderId, revision);
            // Follow the attempt the hub answered for (it echoes ours).
            attemptId = answered.attemptId;
            show(answered);
            continue;
          }
          if (current.state !== 'RESERVED') return;
          show(await getCardCheckout(attemptId));
        } catch (error) {
          if (away(error)) {
            fail(sent || latest.current !== null ? MAYBE_LIVE : HUB_AWAY_UNKNOWN);
            // Nothing was sent: stop, so the hub coming back never starts a payment the
            // cashier may already have taken in cash. Otherwise keep checking.
            if (!sent && latest.current === null) return;
            continue;
          }
          if (error instanceof ApiError && error.code === 'CARD_PAYMENTS_OFF') {
            fail(sent || latest.current !== null ? CARDS_OFF_WHILE_OPEN : CARDS_OFF);
            return;
          }
          if (
            error instanceof ApiError &&
            error.status === 409 &&
            error.code !== 'CARD_CONFLICT' &&
            latest.current === null
          ) {
            // Another start won (a reopen or a second terminal): follow that payment.
            try {
              const existing = await open();
              if (existing) {
                attemptId = existing.attemptId;
                show(existing);
                continue;
              }
            } catch {
              // fall through to the hub's refusal
            }
          }
          fail(describeError(error));
          if (latest.current?.state !== 'RESERVED') return;
        }
      }
    })();
  }, [orderId, revision, noStart, pollMs, show, fail]);

  const retry = async () => {
    if (!status) return;
    setRefusal(null);
    setBusy(true);
    try {
      const res = await retryCardCheckout(status.attemptId, status.generation);
      show(res.status);
    } catch (error) {
      if (away(error)) fail(MAYBE_LIVE);
      else if (mounted.current) setRefusal(describeError(error));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const cancel = async () => {
    if (!status) return;
    setConfirmCancel(false);
    setRefusal(null);
    setBusy(true);
    try {
      show(await cancelCardCheckout(status.attemptId));
    } catch (error) {
      if (away(error)) fail(MAYBE_LIVE);
      else if (mounted.current) setRefusal(describeError(error));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const phase = status?.phase;
  const finished = status !== null && status.state !== 'RESERVED';
  const phaseText =
    status === null
      ? problem === null
        ? 'Starting the card payment…'
        : null
      : status.state === 'RESERVED' && status.phase === 'CAPTURED'
        ? 'Card approved. The hub is still booking the payment.'
        : PHASE_TEXT[status.phase];
  return (
    <Sheet
      open
      onClose={onClose}
      title="Card payment"
      side="right"
      dismissOnBackdrop={dismissOnBackdrop}
      actions={
        <>
          {status?.canRetry === true && !confirmCancel && (
            <Button size="lg" loading={busy} onClick={() => void retry()}>
              Present again
            </Button>
          )}
          {status?.canCancel === true && !confirmCancel && (
            <Button
              size="lg"
              variant="danger"
              disabled={busy}
              onClick={() => {
                setConfirmCancel(true);
              }}
            >
              Cancel payment
            </Button>
          )}
          {confirmCancel && (
            <>
              <Button size="lg" variant="danger" loading={busy} onClick={() => void cancel()}>
                Yes, cancel it
              </Button>
              <Button
                size="lg"
                variant="secondary"
                onClick={() => {
                  setConfirmCancel(false);
                }}
              >
                Keep payment
              </Button>
            </>
          )}
          {!confirmCancel && (
            <Button size="lg" variant="secondary" onClick={onClose}>
              {finished ? 'Done' : 'Close'}
            </Button>
          )}
        </>
      }
    >
      {status !== null && (
        <p className="pos-card-amount" aria-live="polite">
          <span className="ui-sr-only">Card amount </span>
          {money(status.baseCents + status.tipCents)}
          {status.presentations > 1 && (
            <small> · presented {String(status.presentations)} times</small>
          )}
        </p>
      )}
      <p className={`pos-card-phase pos-card-${(phase ?? 'starting').toLowerCase()}`} role="status">
        {phaseText}
      </p>
      {status?.exception != null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {EXCEPTION_TEXT}
        </p>
      )}
      {confirmCancel && (
        <p className="pos-banner pos-banner-warning" role="alert">
          Cancel this card payment? The hub checks the reader first. If the card was already
          approved, the payment stands and nothing is cancelled.
        </p>
      )}
      {refusal !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {refusal}
        </p>
      )}
      {problem !== null && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {problem}
        </p>
      )}
      {status?.state === 'RESERVED' && (
        <p className="pos-muted">
          You can close this; the hub keeps following the payment and the order updates when it is
          paid.
        </p>
      )}
    </Sheet>
  );
}
