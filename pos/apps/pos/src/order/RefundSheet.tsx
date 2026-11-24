import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import {
  ApiError,
  describeError,
  getCardRefund,
  orderCardRefunds,
  startCardRefund,
  type CardRefundStatus,
  type OrderCardRefunds,
  type RefundReason,
} from '../api';
import { newOrderId } from '../sync/localOrder';
import { money } from './menuView';
import { approvalChallenge, OverrideSheet, overridable } from './OverrideSheet';

export interface RefundSheetProps {
  orderId: string;
  displayNumber: number | null;
  /** Preselected why (ORDER_CANCELLED right after cancelling a card-paid order). */
  initialReason?: RefundReason | undefined;
  /** How often to ask the hub about a refund Stripe has not finished. */
  pollMs?: number | undefined;
  /** The hub booked a refund: the caller reloads the order. */
  onRefunded: (status: CardRefundStatus) => void;
  onClose: () => void;
}

const REASONS: readonly { value: RefundReason; label: string }[] = [
  { value: 'CUSTOMER_COMPLAINT', label: 'Customer complaint' },
  { value: 'WRONG_ORDER', label: 'Wrong order' },
  { value: 'ORDER_CANCELLED', label: 'Order cancelled' },
  { value: 'CHARGED_TWICE', label: 'Charged twice' },
  { value: 'OTHER', label: 'Other' },
];

/** What the screen says once the hub answered: never "take cash" or "charge again". */
function outcome(status: CardRefundStatus): {
  tone: 'success' | 'warning' | 'error';
  text: string;
} {
  const amount = money(status.amountCents);
  if (status.moneyReturned && status.state !== 'SUCCEEDED')
    return {
      tone: 'warning',
      text: `The card company returned ${amount} to the card, but the hub has not recorded it yet. Do not refund again and do not give cash; tell a manager.`,
    };
  if (status.needsReview && status.state !== 'SUCCEEDED')
    return {
      tone: 'error',
      text: `The hub could not settle this ${amount} refund by itself. Do not give cash and do not refund again: ask a manager to check it in Card payments.`,
    };
  switch (status.state) {
    case 'SUCCEEDED':
      return { tone: 'success', text: `Refunded ${amount} to the card.` };
    case 'REQUESTED':
      return {
        tone: 'warning',
        text: `Sending the ${amount} refund to the card company. The hub finishes it by itself: do not give cash.`,
      };
    case 'PENDING':
      return {
        tone: 'warning',
        text: `The card company is processing the ${amount} refund. The hub finishes it by itself: do not give cash.`,
      };
    case 'CANCELLED':
      return {
        tone: 'error',
        text: 'The card company cancelled this refund. Nothing was refunded.',
      };
    case 'FAILED':
      return {
        tone: 'error',
        text:
          status.failure === 'REFUSED'
            ? 'The card company refused this refund. Nothing was refunded. Ask a manager to check the payment in the Stripe Dashboard.'
            : status.failure === 'NOT_CREATED'
              ? 'The refund never reached the card company. Nothing was refunded; you can try again.'
              : 'The refund failed at the card company. Nothing was refunded.',
      };
  }
}

/** The hub did not answer, or answered "try again later": the refund may have been saved. */
const away = (error: unknown) =>
  error instanceof ApiError &&
  (error.status === 0 || (error.status >= 500 && error.code !== 'CARD_PAYMENTS_OFF'));

const MAYBE_MADE =
  'Cannot reach the hub. This refund may have gone through: do not give cash and do not refund again. Checking…';
const NOT_MADE =
  'The hub has no record of this refund, so nothing was refunded. Try again sends the same refund; it cannot go through twice.';

/**
 * Card refund for one order (M6-T09). Pick the card payment, all of what is left or part of
 * it, and why; a cashier gets a manager's PIN for exactly this refund. The hub refunds through
 * Stripe and books it only once Stripe confirms, so the sheet reports what the hub knows and
 * keeps asking while Stripe works. Card tips are not refunded here (tips wait on Q-10/Q-39).
 */
export function RefundSheet({
  orderId,
  displayNumber,
  initialReason,
  pollMs = 2000,
  onRefunded,
  onClose,
}: RefundSheetProps) {
  const [data, setData] = useState<OrderCardRefunds | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [paymentId, setPaymentId] = useState<string | null>(null);
  const [part, setPart] = useState(false);
  const [digits, setDigits] = useState('');
  const [reason, setReason] = useState<RefundReason | null>(initialReason ?? null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [result, setResult] = useState<CardRefundStatus | null>(null);
  const [approval, setApproval] = useState<{ challenge: string | undefined } | null>(null);
  // The hub did not answer a refund request: it may have been saved (and refunded). The form
  // is locked to that one refund until the hub says what happened to it.
  const [unsure, setUnsure] = useState<{
    refundId: string;
    amountCents: number;
    missing: boolean;
  } | null>(null);
  const lastOverride = useRef<string | undefined>(undefined);
  // One refund id per refund the cashier means: kept across the manager's approval (the
  // approval names it), new once anything about the refund changes.
  const refundId = useRef<string | null>(null);
  // At 1024x768 the keypad sits below the reasons: bring it into view when it opens.
  const pad = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = pad.current;
    // jsdom has no scrollIntoView.
    if (part && el !== null && typeof el.scrollIntoView === 'function')
      el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [part]);
  const mounted = useRef(true);
  const reported = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const loaded = await orderCardRefunds(orderId);
      if (!mounted.current) return;
      setData(loaded);
      setLoadError(null);
      const first = loaded.payments.find((p) => p.refundable && p.refundableCents > 0);
      setPaymentId((current) => current ?? first?.paymentId ?? null);
    } catch (error) {
      if (mounted.current) setLoadError(describeError(error));
    }
  }, [orderId]);
  useEffect(() => {
    void load();
  }, [load]);

  const payment = data?.payments.find((p) => p.paymentId === paymentId) ?? null;
  const left = payment?.refundableCents ?? 0;
  const amount = part ? Number(digits === '' ? '0' : digits) : left;
  const noteOk = reason !== 'OTHER' || note.trim() !== '';
  const valid = payment !== null && amount > 0 && amount <= left && reason !== null && noteOk;
  const changed = () => {
    refundId.current = null;
    setRefusal(null);
  };

  const show = useCallback(
    (status: CardRefundStatus) => {
      if (!mounted.current) return;
      setResult(status);
      if (status.state === 'SUCCEEDED' && !reported.current) {
        reported.current = true;
        onRefunded(status);
      }
    },
    [onRefunded],
  );

  // Stripe not finished: keep asking the hub (it finishes the refund either way). A missed
  // answer (hub busy, network blip) only skips one look; the next one still runs.
  const openId =
    result !== null && (result.state === 'REQUESTED' || result.state === 'PENDING')
      ? result.refundId
      : null;
  const asking = useRef(false);
  useEffect(() => {
    if (openId === null) return;
    const timer = setInterval(() => {
      if (asking.current) return;
      asking.current = true;
      void getCardRefund(openId)
        .then(show, () => undefined)
        .finally(() => {
          asking.current = false;
        });
    }, pollMs);
    return () => {
      clearInterval(timer);
    };
  }, [openId, pollMs, show]);

  // Outcome unknown: ask the hub about that refund until it answers. Found: show it. Not
  // found: say so and offer the same refund again (same id: the hub makes it at most once).
  const unsureId = unsure?.refundId ?? null;
  useEffect(() => {
    if (unsureId === null) return;
    let looking = false;
    const look = () => {
      if (looking) return;
      looking = true;
      void getCardRefund(unsureId)
        .then(
          (status) => {
            if (!mounted.current) return;
            setUnsure(null);
            setRefusal(null);
            show(status);
          },
          (error: unknown) => {
            if (mounted.current && error instanceof ApiError && error.status === 404)
              setUnsure((u) => (u === null ? u : { ...u, missing: true }));
          },
        )
        .finally(() => {
          looking = false;
        });
    };
    look();
    const timer = setInterval(look, pollMs);
    return () => {
      clearInterval(timer);
    };
  }, [unsureId, pollMs, show]);

  const submit = async (overrideId?: string) => {
    if (!valid) return;
    refundId.current ??= newOrderId();
    lastOverride.current = overrideId;
    const id = refundId.current;
    setBusy(true);
    setRefusal(null);
    try {
      const status = await startCardRefund({
        refundId: id,
        paymentId: payment.paymentId,
        amountCents: amount,
        reason,
        ...(reason === 'OTHER' ? { note: note.trim() } : {}),
        ...(overrideId === undefined ? {} : { overrideId }),
      });
      if (mounted.current) setUnsure(null);
      show(status);
    } catch (error) {
      if (!mounted.current) return;
      if (away(error)) {
        setUnsure({ refundId: id, amountCents: amount, missing: false });
        return;
      }
      if (overridable(error) === 'REFUND') setApproval({ challenge: approvalChallenge(error) });
      else {
        // A used or expired approval: the next try asks the manager again.
        if (error instanceof ApiError && error.code === 'REFUND_APPROVAL_SPENT')
          lastOverride.current = undefined;
        setRefusal(describeError(error));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const what = `${money(amount)} on ${displayNumber === null ? 'this order' : `order #${String(displayNumber)}`} (${
    REASONS.find((r) => r.value === reason)?.label.toLowerCase() ?? ''
  })`;
  if (approval !== null)
    return (
      <OverrideSheet
        permission="REFUND"
        what={what}
        challenge={approval.challenge}
        onApproved={(overrideId) => {
          setApproval(null);
          void submit(overrideId);
        }}
        onClose={() => {
          setApproval(null);
        }}
      />
    );

  const title = `Refund card${displayNumber === null ? '' : ` · order #${String(displayNumber)}`}`;
  const said = result === null ? null : outcome(result);
  return (
    <Sheet
      open
      onClose={onClose}
      title={title}
      side="right"
      dismissOnBackdrop={false}
      actions={
        result === null && unsure !== null ? (
          <>
            <Button size="lg" variant="secondary" onClick={onClose}>
              Close
            </Button>
            {unsure.missing && (
              <Button
                size="lg"
                variant="danger"
                loading={busy}
                onClick={() => void submit(lastOverride.current)}
              >
                Try again
              </Button>
            )}
          </>
        ) : result === null ? (
          <>
            <Button size="lg" variant="secondary" onClick={onClose}>
              Not now
            </Button>
            {payment !== null && left > 0 && (
              <Button
                size="lg"
                variant="danger"
                disabled={!valid || busy}
                loading={busy}
                onClick={() => void submit()}
              >
                Refund {money(amount)}
              </Button>
            )}
          </>
        ) : (
          <>
            {result.state === 'FAILED' && result.failure === 'NOT_CREATED' && (
              <Button
                size="lg"
                variant="secondary"
                onClick={() => {
                  setResult(null);
                  changed();
                  void load();
                }}
              >
                Try again
              </Button>
            )}
            <Button size="lg" onClick={onClose}>
              Done
            </Button>
          </>
        )
      }
    >
      {said !== null && result !== null ? (
        <>
          <p className="pos-card-amount">{money(result.amountCents)}</p>
          <p className={`pos-card-phase pos-refund-${said.tone}`} role="status" aria-live="polite">
            {said.text}
          </p>
        </>
      ) : unsure !== null ? (
        <>
          <p className="pos-card-amount">{money(unsure.amountCents)}</p>
          <p
            className={`pos-card-phase pos-refund-${unsure.missing ? 'warning' : 'error'}`}
            role="alert"
          >
            {unsure.missing ? NOT_MADE : MAYBE_MADE}
          </p>
          {refusal !== null && (
            <p className="pos-banner pos-banner-error" role="alert">
              {refusal}
            </p>
          )}
        </>
      ) : loadError !== null ? (
        <p className="pos-banner pos-banner-error" role="alert">
          Could not load this order’s card payments: {loadError}
        </p>
      ) : data === null ? (
        <p role="status">Loading the card payments…</p>
      ) : data.payments.length === 0 ? (
        <p className="pos-banner pos-banner-info" role="status">
          No card payment on this order. Cash is given back from the drawer: tell the manager (cash
          refunds come to the POS with the cash drawer).
        </p>
      ) : (
        <>
          <fieldset className="pos-refund-group">
            <legend>Card payment</legend>
            <div className="pos-chips" role="radiogroup" aria-label="Card payment">
              {data.payments.map((p) => (
                <button
                  key={p.paymentId}
                  type="button"
                  role="radio"
                  className="pos-chip pos-refund-payment ui-target"
                  aria-checked={p.paymentId === paymentId}
                  disabled={!p.refundable || p.refundableCents === 0}
                  onClick={() => {
                    setPaymentId(p.paymentId);
                    setPart(false);
                    setDigits('');
                    changed();
                  }}
                >
                  <strong>Card {money(p.amountCents)}</strong>
                  <span>
                    {!p.refundable
                      ? 'refund it in the Stripe Dashboard'
                      : p.refundableCents === 0
                        ? p.heldCents > 0
                          ? `${money(p.heldCents)} being refunded`
                          : 'fully refunded'
                        : `${money(p.refundableCents)} left${
                            p.refundedCents > 0 ? ` · ${money(p.refundedCents)} refunded` : ''
                          }${p.heldCents > 0 ? ` · ${money(p.heldCents)} being refunded` : ''}`}
                  </span>
                </button>
              ))}
            </div>
          </fieldset>
          {payment !== null && left > 0 && (
            <>
              <fieldset className="pos-refund-group">
                <legend>Why</legend>
                <div className="pos-chips" role="radiogroup" aria-label="Reason">
                  {REASONS.map((r) => (
                    <button
                      key={r.value}
                      type="button"
                      role="radio"
                      className="pos-chip ui-target"
                      aria-checked={reason === r.value}
                      onClick={() => {
                        setReason(r.value);
                        changed();
                      }}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
                {reason === 'OTHER' && (
                  <label className="pos-field">
                    <span>Why</span>
                    <textarea
                      rows={2}
                      maxLength={200}
                      value={note}
                      onChange={(e) => {
                        setNote(e.target.value);
                        changed();
                      }}
                    />
                  </label>
                )}
              </fieldset>
              <fieldset className="pos-refund-group">
                <legend>How much</legend>
                <div className="pos-chips" role="radiogroup" aria-label="Amount">
                  <button
                    type="button"
                    role="radio"
                    className="pos-chip ui-target"
                    aria-checked={!part}
                    onClick={() => {
                      setPart(false);
                      changed();
                    }}
                  >
                    All {money(left)}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    className="pos-chip ui-target"
                    aria-checked={part}
                    onClick={() => {
                      setPart(true);
                      changed();
                    }}
                  >
                    Part of it
                  </button>
                </div>
                {part && (
                  <div ref={pad}>
                    <Numpad
                      label="Refund amount"
                      displayLabel="Refund"
                      value={digits}
                      display={money(amount)}
                      maxLength={9}
                      onChange={(value) => {
                        setDigits(value);
                        changed();
                      }}
                    />
                    {amount > left && (
                      <p className="pos-banner pos-banner-warning" role="alert">
                        Only {money(left)} is left to refund on this card.
                      </p>
                    )}
                  </div>
                )}
              </fieldset>
              <p className="pos-refund-hint">
                The money goes back to the same card; the customer sees it in a few days.
                {payment.tipCents > 0 && ' The card tip is not refunded here.'}
              </p>
            </>
          )}
          {refusal !== null && (
            <p className="pos-banner pos-banner-error" role="alert">
              {refusal}
            </p>
          )}
        </>
      )}
    </Sheet>
  );
}
