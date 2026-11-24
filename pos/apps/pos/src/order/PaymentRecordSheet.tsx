import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrderTenders, TenderUndoReason } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { formatShopTime } from '../shell/shopTime';
import { ApiError, describeError, getOrderTenders, idempotencyKey, undoTender } from '../api';
import { money } from './menuView';
import { approvalChallenge, OverrideSheet, overridable } from './OverrideSheet';
import { RecordRefund } from './RecordRefund';
import { ReceiptButton } from '../printing/ReceiptButton';

export interface PaymentRecordSheetProps {
  orderId: string;
  /** The order revision on screen; the hub refuses an undo for an older one. */
  revision: number;
  displayNumber: number | null;
  /** The signed-in employee may record a refund on a completed order (REFUND). */
  canRefund?: boolean | undefined;
  /** A payment was undone or refunded; the caller reloads the order. */
  onChanged: () => void;
  onClose: () => void;
}

type Payment = OrderTenders['payments'][number];

const KIND: Readonly<Record<Payment['tender'], string>> = {
  CASH: 'Cash',
  CREDIT: 'Credit card',
  DRIVER_CASH: 'Cash collected by the driver',
  CARD_READER: 'Card on the reader',
  CUSTOMER_CREDIT: 'Customer credit',
};

const REASONS: readonly { reason: TenderUndoReason; label: string; help: string }[] = [
  {
    reason: 'WRONG_BUTTON',
    label: 'Wrong button',
    help: 'It was paid the other way. Undo it, then press Pay and choose the right one.',
  },
  {
    reason: 'NOT_PAID',
    label: 'Not paid yet',
    help: 'It was recorded by mistake. The order will show Pay again.',
  },
  {
    reason: 'MONEY_RETURNED',
    label: 'Money given back',
    help: 'The customer got the money back: cash from the register, or a refund keyed on the card terminal.',
  },
];

/**
 * ADR-0019: undoing a payment by customer credit moves no money either: the credit goes back
 * on the customer's file. Each reason says so instead of naming the register or the card.
 */
const CREDIT_BACK = "The credit goes back on the customer's file.";
const CREDIT_HELP: Readonly<Record<TenderUndoReason, string>> = {
  WRONG_BUTTON: `It was paid another way. ${CREDIT_BACK} Then press Pay and choose the right one.`,
  NOT_PAID: `It was recorded by mistake. ${CREDIT_BACK} The order will show Pay again.`,
  MONEY_RETURNED: `The customer gets the credit back. ${CREDIT_BACK}`,
};
/** The hub refuses a refund of a payment by credit (TENDER_REFUND_CUSTOMER_CREDIT). */
const CREDIT_NO_REFUND =
  'Customer credit is not refunded: it is put back by undoing the payment or cancelling the order.';

const helpFor = (payment: Payment, reason: TenderUndoReason | null): string =>
  reason === null
    ? 'Press what happened first.'
    : payment.tender === 'CUSTOMER_CREDIT'
      ? CREDIT_HELP[reason]
      : (REASONS.find((r) => r.reason === reason)?.help ?? 'Press what happened first.');

/**
 * The reasons the hub accepts for undoing this payment: its own list. A hub that does not
 * send one accepts every reason for a counter payment, and for cash a driver collected only
 * money given back (Q-81; it refuses the others with TENDER_DRIVER_CASH_RETURN_ONLY).
 */
function reasonsFor(p: Payment): typeof REASONS {
  const sent = p as Partial<Payment>;
  if (sent.undoReasons !== undefined)
    return REASONS.filter((r) => sent.undoReasons?.includes(r.reason));
  const driverCash = (sent.originalTender ?? p.tender) === 'DRIVER_CASH';
  return driverCash ? REASONS.filter((r) => r.reason === 'MONEY_RETURNED') : REASONS;
}

const NOT_CASHED_OUT =
  'Cash this driver out first; then the money can be given back from the drawer.';
/** Q-89: the hub takes a refund now, off what the driver hands in; an undo still waits. */
const HELD_BY_DRIVER =
  'The driver still holds this cash. A refund now comes off what the driver hands in; the register does not open.';

const time = (iso: string) => formatShopTime(iso);

const HUB_AWAY =
  'The hub did not answer, so this may not be undone yet. Press Try again: it sends the same request and cannot undo twice. Or close this and look at the order.';

/** The hub looked at the request and said no: nothing was changed. Anything else is unknown. */
const refused = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code.startsWith('TENDER_') || error.code === 'VALIDATION_FAILED');

interface Press {
  key: string;
  paymentId: string;
  reason: TenderUndoReason;
  overrideId?: string;
}

/**
 * M6-T06b: what was recorded as paid on this order, and a way to take a record back: the
 * wrong button, recorded by mistake, or the money was given back. Undoing moves no money by
 * itself; it makes the books say what happened. A manager's PIN approves a cashier's undo.
 */
export function PaymentRecordSheet({
  orderId,
  revision,
  displayNumber,
  canRefund = false,
  onChanged,
  onClose,
}: PaymentRecordSheetProps) {
  /** The payment a refund is being recorded on (M6-T06c2). */
  const [refunding, setRefunding] = useState<Payment | null>(null);
  const [refundedNote, setRefundedNote] = useState<string | null>(null);
  // Each refund moves the order on by one revision; the next one in this sheet uses it.
  const [liveRevision, setLiveRevision] = useState(revision);
  useEffect(() => {
    setLiveRevision((r) => Math.max(r, revision));
  }, [revision]);
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The payment being undone, before a reason is chosen. */
  const [choosing, setChoosing] = useState<Payment | null>(null);
  const [reason, setReason] = useState<TenderUndoReason | null>(null);
  const [press, setPress] = useState<Press | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const [approval, setApproval] = useState<{ challenge: string | undefined } | null>(null);
  const [undone, setUndone] = useState<Payment | null>(null);
  const mounted = useRef(true);
  const sending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const list = await getOrderTenders(orderId);
      if (!mounted.current) return;
      setPayments(list.payments);
      setLoadError(null);
    } catch (error) {
      if (mounted.current) setLoadError(describeError(error));
    }
  }, [orderId]);
  useEffect(() => {
    void load();
  }, [load]);

  const send = async (next: Press, payment: Payment) => {
    if (sending.current) return;
    sending.current = true;
    setPress(next);
    setBusy(true);
    setProblem(null);
    try {
      await undoTender(
        {
          paymentId: next.paymentId,
          orderId,
          expectedRevision: revision,
          reason: next.reason,
          ...(next.overrideId === undefined ? {} : { overrideId: next.overrideId }),
        },
        next.key,
      );
      if (!mounted.current) return;
      setUndone(payment);
      setChoosing(null);
      setPress(null);
      onChanged();
      void load();
    } catch (error) {
      if (!mounted.current) return;
      if (overridable(error) === 'REFUND') {
        // Not allowed alone: a manager's PIN approves exactly this undo.
        setPress(null);
        setApproval({ challenge: approvalChallenge(error) });
      } else if (refused(error)) {
        setPress(null);
        setProblem({
          text:
            error.code === 'TENDER_CONFLICT'
              ? 'The order changed since this screen opened. Close this and open it again.'
              : error.code === 'TENDER_ALREADY_UNDONE'
                ? 'This payment was already undone.'
                : error.message,
          retry: false,
        });
        void load();
      } else setProblem({ text: HUB_AWAY, retry: true });
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const title =
    displayNumber === null ? 'Payment record' : `Payment record · order #${String(displayNumber)}`;

  if (approval !== null && choosing !== null && reason !== null)
    return (
      <OverrideSheet
        permission="REFUND"
        what={`undo ${money(choosing.amountCents)} ${KIND[choosing.tender].toLowerCase()} on ${displayNumber === null ? 'this order' : `order #${String(displayNumber)}`}`}
        challenge={approval.challenge}
        onApproved={(overrideId) => {
          setApproval(null);
          void send(
            { key: idempotencyKey(), paymentId: choosing.paymentId, reason, overrideId },
            choosing,
          );
        }}
        onClose={() => {
          setApproval(null);
        }}
      />
    );

  return (
    <Sheet
      open
      title={title}
      side="right"
      onClose={() => {
        if (!busy) onClose();
      }}
      dismissOnBackdrop={false}
      actions={
        // Recording a refund brings its own buttons: the whole form then fits the screen.
        refunding !== null ? undefined : problem?.retry === true &&
          press !== null &&
          choosing !== null ? (
          <>
            <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
              Close and check the order
            </Button>
            <Button
              size="lg"
              loading={busy}
              onClick={() => {
                void send(press, choosing);
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <>
            <ReceiptButton orderId={orderId} disabled={busy} />
            <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
              {undone !== null ? 'Done' : 'Close'}
            </Button>
          </>
        )
      }
    >
      {loadError !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {loadError}
        </p>
      )}
      {problem !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {problem.text}
        </p>
      )}
      {undone !== null && (
        <p className="pos-banner pos-banner-warning" role="status">
          Undone: {money(undone.amountCents)} {KIND[undone.tender].toLowerCase()}.
          {undone.tender === 'CUSTOMER_CREDIT' ? " The credit is back on the customer's file." : ''}{' '}
          The order owes it again; press Pay to record how it is really paid.
        </p>
      )}
      {refundedNote !== null && refunding === null && (
        <p className="pos-banner pos-banner-warning" role="status">
          {refundedNote}
        </p>
      )}
      {payments === null && loadError === null && <p>Loading…</p>}
      {payments?.length === 0 && <p>No payment is recorded on this order.</p>}
      {refunding !== null ? (
        <RecordRefund
          orderId={orderId}
          revision={liveRevision}
          payment={refunding}
          onBusy={setBusy}
          onBack={() => {
            setRefunding(null);
          }}
          onStale={() => {
            onChanged();
            void load();
          }}
          onRecorded={(result) => {
            setLiveRevision(result.orderRevision);
            setRefundedNote(
              `Refund recorded: ${money(result.amountCents)} ${
                result.tender === 'CASH' ? 'cash' : 'credit card'
              }${
                refunding.refundFromDriver === true ? ', off what the driver hands in' : ''
              }. ${money(result.remainingCents)} is left on this payment.`,
            );
            setRefunding(null);
            onChanged();
            void load();
          }}
        />
      ) : choosing === null ? (
        <ul className="pos-payrec-list" aria-label="Payments recorded on this order">
          {payments?.map((p) => (
            <li key={p.paymentId} className={p.undone ? 'pos-payrec-undone' : undefined}>
              <p className="pos-payrec-line">
                <strong>
                  {KIND[p.tender]} {money(p.amountCents)}
                </strong>
                {p.undone ? ' · undone' : ''}
              </p>
              <p className="pos-payrec-who">
                {time(p.recordedAt)}
                {p.recordedBy === null ? '' : ` · ${p.recordedBy}`}
              </p>
              {p.driverNotCashedOut === true &&
                !p.undone &&
                // All of it given back already: there is nothing left to say where from.
                p.refundedCents < p.amountCents && (
                  <p className="pos-pay-hint">
                    {p.refundFromDriver === true ? HELD_BY_DRIVER : NOT_CASHED_OUT}
                  </p>
                )}
              {p.canUndo && reasonsFor(p).length > 0 && (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    setProblem(null);
                    setUndone(null);
                    setReason(null);
                    setChoosing(p);
                  }}
                >
                  Undo this payment
                </Button>
              )}
              {p.refunds.map((r) => (
                <p key={r.refundId} className="pos-payrec-who">
                  Refunded {money(r.amountCents)} · {r.reason} · {time(r.refundedAt)}
                  {r.refundedBy === null ? '' : ` · ${r.refundedBy}`}
                </p>
              ))}
              {p.refundedCents > 0 && (
                <p className="pos-payrec-who">
                  {money(p.amountCents - p.refundedCents)} left of this payment
                </p>
              )}
              {p.tender === 'CUSTOMER_CREDIT' && !p.undone && !p.canUndo && (
                <p className="pos-pay-hint">{CREDIT_NO_REFUND}</p>
              )}
              {p.canRefund &&
                // ADR-0019: never a refund of a payment by credit, whatever an answer says.
                p.tender !== 'CUSTOMER_CREDIT' &&
                (canRefund ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setProblem(null);
                      setRefundedNote(null);
                      setRefunding(p);
                    }}
                  >
                    Record a refund
                  </Button>
                ) : (
                  <p className="pos-pay-hint">A manager signs in to record a refund.</p>
                ))}
            </li>
          ))}
        </ul>
      ) : (
        <div className="pos-payrec-undo" role="group" aria-label="Why is this payment undone?">
          <p className="pos-payrec-line">
            Undo{' '}
            <strong>
              {KIND[choosing.tender]} {money(choosing.amountCents)}
            </strong>
            : what happened?
          </p>
          {choosing.tender === 'CUSTOMER_CREDIT' && <p className="pos-pay-hint">{CREDIT_BACK}</p>}
          <div className="pos-payrec-reasons">
            {reasonsFor(choosing).map((r) => (
              <Button
                key={r.reason}
                size="lg"
                variant={reason === r.reason ? 'primary' : 'secondary'}
                aria-pressed={reason === r.reason}
                disabled={busy || press !== null}
                onClick={() => {
                  setReason(r.reason);
                }}
              >
                {r.label}
              </Button>
            ))}
          </div>
          {/* Always there, with room kept for the longest text: the confirm button under it
              must not move when a reason is pressed. */}
          <p className="pos-pay-hint pos-payrec-help">{helpFor(choosing, reason)}</p>
          <div className="pos-payrec-confirm">
            <Button
              size="lg"
              variant="danger"
              disabled={reason === null || press !== null}
              loading={busy}
              onClick={() => {
                if (reason !== null)
                  void send(
                    { key: idempotencyKey(), paymentId: choosing.paymentId, reason },
                    choosing,
                  );
              }}
            >
              Yes, undo it
            </Button>
            <Button
              size="lg"
              variant="secondary"
              disabled={busy || press !== null}
              onClick={() => {
                setChoosing(null);
                setReason(null);
              }}
            >
              Keep it
            </Button>
          </div>
        </div>
      )}
    </Sheet>
  );
}
