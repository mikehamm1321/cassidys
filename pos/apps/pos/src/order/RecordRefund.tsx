import { useEffect, useRef, useState } from 'react';
import type { OrderTenders, RefundedTenderResult } from '@cassidys/contracts';
import { Button, Numpad } from '@cassidys/ui';
import { ApiError, idempotencyKey } from '../api';
import { refundTender } from '../api/tenders';
import { money } from './menuView';

type Payment = OrderTenders['payments'][number];

/** What happened, in the words staff use; saved as the refund's reason. */
const REASONS = ['Wrong or missing item', 'Quality', 'Late', 'Other'] as const;

const HUB_AWAY =
  'The hub did not answer, so this may not be recorded yet. Press Try again: it sends the same request and cannot record twice.';
const SIGNED_OUT =
  'You were signed out before the hub answered, so this may not be recorded yet. Sign in again and open this payment record: it shows whether the refund is there.';

/**
 * The hub looked at the request and said no: nothing was recorded. Anything else is unknown,
 * and so is "this key was already used": that key may belong to this very refund, saved on
 * an earlier try.
 */
const refused = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  error.code !== 'TENDER_REFUND_KEY_REUSED' &&
  (error.code.startsWith('TENDER_REFUND_') ||
    error.code === 'VALIDATION_FAILED' ||
    error.code === 'PERMISSION_DENIED' ||
    error.code === 'BUSINESS_DAY_CLOSED');

/** One press, exactly as it was first sent: a retry sends this again, never a fresher order. */
interface Press {
  key: string;
  expectedRevision: number;
  amountCents: number;
  reason: string;
}

export interface RecordRefundProps {
  orderId: string;
  /** The order revision the hub has now. */
  revision: number;
  payment: Payment;
  onRecorded: (result: RefundedTenderResult) => void;
  /**
   * The hub refused, or the form is left with a press whose outcome is unknown: the caller
   * reloads the order and its payment record, so what is shown is what the hub has.
   */
  onStale: () => void;
  onBack: () => void;
  onBusy: (busy: boolean) => void;
}

/**
 * M6-T06c2: a manager records money given back on a completed order. Recorded only: cash
 * comes out of the register, a card is refunded on the card terminal. One press, one key: a
 * lost reply can only send the same refund again.
 */
export function RecordRefund({
  orderId,
  revision,
  payment,
  onRecorded,
  onStale,
  onBack,
  onBusy,
}: RecordRefundProps) {
  const leftCents = payment.amountCents - payment.refundedCents;
  const [digits, setDigits] = useState('');
  const [reason, setReason] = useState<string | null>(null);
  const [press, setPress] = useState<Press | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const amountCents = digits === '' ? 0 : Number(digits);
  const tooMuch = amountCents > leftCents;
  const ready = amountCents > 0 && !tooMuch && reason !== null;
  const locked = busy || press !== null;
  // Cash a driver collected is cash too: it was worded as a card refund before (Q-89 review).
  const cash = payment.tender === 'CASH' || payment.tender === 'DRIVER_CASH';
  // Q-89: the driver still holds it, so it comes off the driver's hand-in, not the register.
  const fromDriver = payment.refundFromDriver === true;

  const send = async (next: Press) => {
    if (sending.current) return;
    sending.current = true;
    setPress(next);
    setBusy(true);
    onBusy(true);
    setProblem(null);
    try {
      const result = await refundTender(
        {
          paymentId: payment.paymentId,
          orderId,
          expectedRevision: next.expectedRevision,
          amountCents: next.amountCents,
          reason: next.reason,
        },
        next.key,
      );
      if (mounted.current) onRecorded(result);
    } catch (error) {
      if (!mounted.current) return;
      if (refused(error)) {
        setPress(null);
        setProblem(
          error.code === 'TENDER_REFUND_CONFLICT'
            ? 'The order changed since this screen opened. Close this and open it again.'
            : error.code === 'BUSINESS_DAY_CLOSED'
              ? 'Today is closed, so nothing more can be recorded on it. Record this refund tomorrow.'
              : error.code === 'TENDER_REFUND_CUSTOMER_CREDIT'
                ? "Not recorded: customer credit is not refunded. Undo the payment or cancel the order to put it back on the customer's file."
                : error.message,
        );
        onStale();
      } else setProblem(error instanceof ApiError && error.status === 401 ? SIGNED_OUT : HUB_AWAY);
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
      onBusy(false);
    }
  };

  return (
    <div className="pos-payrec-refund" role="group" aria-label="Record a refund">
      {problem !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {problem}
        </p>
      )}
      <p className="pos-payrec-line">
        Money given back on{' '}
        <strong>
          {cash ? 'Cash' : 'Credit card'} {money(payment.amountCents)}
        </strong>
        . Up to {money(leftCents)}.
      </p>
      <Numpad
        value={digits}
        onChange={setDigits}
        maxLength={7}
        label="Amount given back"
        display={money(amountCents)}
        displayLabel="Amount given back"
        disabled={locked}
        quick={[{ label: `All of it ${money(leftCents)}`, value: String(leftCents) }]}
      />
      <div className="pos-payrec-reasons">
        {REASONS.map((r) => (
          <Button
            key={r}
            variant={reason === r ? 'primary' : 'secondary'}
            aria-pressed={reason === r}
            disabled={locked}
            onClick={() => {
              setReason(r);
            }}
          >
            {r}
          </Button>
        ))}
      </div>
      {/* Always there, so the confirm button under it does not move. */}
      <p className="pos-pay-hint pos-payrec-help">
        {tooMuch
          ? `No more than ${money(leftCents)} is left on this payment.`
          : !ready
            ? 'Type the amount, then press what happened.'
            : fromDriver
              ? `The driver gives ${money(amountCents)} back from the cash they hold: it comes off what the driver hands in, and the register does not open. Record it once the customer has the money.`
              : cash
                ? `Give ${money(amountCents)} from the register, then record it.`
                : `Refund ${money(amountCents)} on the card terminal first, then record it.`}
      </p>
      <div className="pos-payrec-confirm">
        {press !== null && !busy ? (
          <Button
            size="lg"
            onClick={() => {
              void send(press);
            }}
          >
            Try again
          </Button>
        ) : (
          <Button
            size="lg"
            variant="danger"
            disabled={!ready || press !== null}
            loading={busy}
            onClick={() => {
              if (ready)
                void send({
                  key: idempotencyKey(),
                  expectedRevision: revision,
                  amountCents,
                  reason,
                });
            }}
          >
            Record refund{amountCents > 0 && !tooMuch ? ` ${money(amountCents)}` : ''}
          </Button>
        )}
        <Button
          size="lg"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            // Leaving with a press nobody answered: it may have been recorded.
            if (press !== null) onStale();
            onBack();
          }}
        >
          Back
        </Button>
      </div>
    </div>
  );
}
