import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrderTenders, TenderUndoReason } from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { ApiError, describeError, getOrderTenders, idempotencyKey, undoTender } from '../api';
import { money } from './menuView';
import { approvalChallenge, OverrideSheet, overridable } from './OverrideSheet';

export interface PaymentRecordSheetProps {
  orderId: string;
  /** The order revision on screen; the hub refuses an undo for an older one. */
  revision: number;
  displayNumber: number | null;
  /** A payment was undone; the caller reloads the order (it owes money again). */
  onChanged: () => void;
  onClose: () => void;
}

type Payment = OrderTenders['payments'][number];

const KIND: Readonly<Record<Payment['tender'], string>> = {
  CASH: 'Cash',
  CREDIT: 'Credit card',
  DRIVER_CASH: 'Cash collected by the driver',
  CARD_READER: 'Card on the reader',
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

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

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
  onChanged,
  onClose,
}: PaymentRecordSheetProps) {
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
        what={`undo ${money(choosing.amountCents)} ${KIND[choosing.tender].toLowerCase()} on order #${String(displayNumber ?? '—')}`}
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
        problem?.retry === true && press !== null && choosing !== null ? (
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
          <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
            {undone !== null ? 'Done' : 'Close'}
          </Button>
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
          Undone: {money(undone.amountCents)} {KIND[undone.tender].toLowerCase()}. The order owes it
          again; press Pay to record how it is really paid.
        </p>
      )}
      {payments === null && loadError === null && <p>Loading…</p>}
      {payments?.length === 0 && <p>No payment is recorded on this order.</p>}
      {choosing === null ? (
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
              {p.canUndo && (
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
          <div className="pos-payrec-reasons">
            {REASONS.map((r) => (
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
          <p className="pos-pay-hint pos-payrec-help">
            {REASONS.find((r) => r.reason === reason)?.help ?? 'Press what happened first.'}
          </p>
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
