import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import { ApiError, idempotencyKey, recordTender, type RecordedTenderResult } from '../api';
import { money } from './menuView';

export interface PaySheetProps {
  orderId: string;
  /** The order revision the amount below belongs to. */
  revision: number;
  displayNumber: number | null;
  /** The whole balance due, from the hub's priced order. */
  dueCents: number;
  /** Delivery cash is collected by the driver: only Credit is offered here. */
  delivery: boolean;
  /** Why no payment can be recorded right now (changes waiting for the hub, part paid). */
  blocked?: string | undefined;
  /** The hub recorded the payment; the caller reloads the order. */
  onPaid: (result: RecordedTenderResult) => void;
  onClose: () => void;
}

/** Bills a customer is likely to hand over for this amount, smallest first, without repeats. */
export function cashSuggestions(dueCents: number): number[] {
  const up = (step: number) => Math.ceil(dueCents / step) * step;
  const out: number[] = [];
  for (const amount of [up(100), up(500), up(1000), up(2000), up(5000), up(10000)])
    if (amount > dueCents && !out.includes(amount)) out.push(amount);
  return out.slice(0, 4);
}

interface Press {
  key: string;
  tender: 'CASH' | 'CREDIT';
  tenderedCents?: number;
}

const HUB_AWAY =
  'The hub did not answer, so this payment may not be recorded yet. Press Try again: it sends the same record and cannot be recorded twice. Or close this and look at the order: if it still shows Pay, nothing was recorded.';

/** The hub looked at the request and said no: nothing was recorded. Anything else is unknown. */
const refused = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code.startsWith('TENDER_') || error.code === 'VALIDATION_FAILED');

/**
 * M6-T06 (ADR-0014): the cashier says how the order was paid. Cash: tap what the customer
 * handed over and read the change. Credit: the card was charged on the shop's own card
 * terminal. The POS charges nothing; the hub records the payment once.
 *
 * After a press no other choice can be pressed until the hub answers: a lost reply (or any
 * answer that is not a clear refusal: a busy hub, an ended session) is asked again with the
 * same key, so one press can never become two payments or change its kind. The cashier can
 * always close the sheet and look at the order instead; the hub records a payment only once.
 */
export function PaySheet({
  orderId,
  revision,
  displayNumber,
  dueCents,
  delivery,
  blocked,
  onPaid,
  onClose,
}: PaySheetProps) {
  const [press, setPress] = useState<Press | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const [result, setResult] = useState<RecordedTenderResult | null>(null);
  const [other, setOther] = useState<string | null>(null);
  const mounted = useRef(true);
  /** One request at a time, whatever was tapped or typed twice. */
  const sending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Install before the recorded state is painted: a fast Enter must work as soon as
  // the customer change and Done button are visible, without a passive-effect gap.
  useLayoutEffect(() => {
    if (result === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [result, onClose]);
  const suggestions = useMemo(() => cashSuggestions(dueCents), [dueCents]);

  const send = async (next: Press) => {
    if (sending.current) return;
    sending.current = true;
    setPress(next);
    setBusy(true);
    setProblem(null);
    try {
      const saved = await recordTender(
        {
          orderId,
          expectedRevision: revision,
          tender: next.tender,
          amountCents: dueCents,
          ...(next.tenderedCents === undefined ? {} : { tenderedCents: next.tenderedCents }),
        },
        next.key,
      );
      if (!mounted.current) return;
      setResult(saved);
      onPaid(saved);
    } catch (error) {
      if (!mounted.current) return;
      if (refused(error)) {
        // A clear refusal: nothing was recorded, so the cashier may choose again.
        setPress(null);
        setProblem({
          text:
            error.code === 'TENDER_CONFLICT' || error.code === 'TENDER_AMOUNT_MISMATCH'
              ? 'The order changed since this screen opened. Close this, check the order, and press Pay again.'
              : error.code === 'TENDER_ORDER_UNAVAILABLE'
                ? 'This order is already paid or closed. Close this and check the order.'
                : error.message,
          retry: false,
        });
      }
      // No answer, a hub error, "still working on it", an ended session: the record may
      // exist. Only the same press can be sent again.
      else setProblem({ text: HUB_AWAY, retry: true });
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const choose = (tender: 'CASH' | 'CREDIT', tenderedCents?: number) => {
    if (busy || press !== null || result !== null || blocked !== undefined) return;
    void send({
      key: idempotencyKey(),
      tender,
      ...(tenderedCents === undefined ? {} : { tenderedCents }),
    });
  };
  const locked = busy || press !== null || blocked !== undefined;
  const title = displayNumber === null ? 'Payment' : `Payment · order #${String(displayNumber)}`;
  const otherCents = other === null || other === '' ? 0 : Number(other);

  return (
    <Sheet
      open
      title={title}
      side="right"
      onClose={() => {
        // Never while a request is on its way; otherwise the order screen shows the truth.
        if (!busy) onClose();
      }}
      dismissOnBackdrop={false}
      actions={
        result !== null ? (
          <Button size="lg" shortcut="Enter" onClick={onClose}>
            Done
          </Button>
        ) : problem?.retry === true && press !== null ? (
          <>
            <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
              Close and check the order
            </Button>
            <Button
              size="lg"
              loading={busy}
              onClick={() => {
                void send(press);
              }}
            >
              Try again
            </Button>
          </>
        ) : (
          <Button size="lg" variant="secondary" disabled={busy || press !== null} onClick={onClose}>
            Close
          </Button>
        )
      }
    >
      <p className="pos-pay-amount" aria-live="polite">
        <span className="ui-sr-only">Amount due </span>
        {money(dueCents)}
      </p>
      {blocked !== undefined && result === null && (
        <p className="pos-banner pos-banner-warning" role="alert">
          {blocked}
        </p>
      )}
      {problem !== null && (
        <p className="pos-banner pos-banner-error" role="alert">
          {problem.text}
        </p>
      )}
      {result !== null ? (
        <div className="pos-pay-result" role="status">
          {result.tender === 'CASH' ? (
            <>
              <p className="pos-pay-change">
                Change due <strong>{money(result.changeCents)}</strong>
              </p>
              <p>Paid in cash. Recorded.</p>
            </>
          ) : (
            <p className="pos-pay-change">Paid by credit card. Recorded.</p>
          )}
        </div>
      ) : other !== null ? (
        <div className="pos-pay-other">
          <Numpad
            value={other}
            onChange={setOther}
            maxLength={7}
            label="Cash handed over"
            display={money(otherCents)}
            displayLabel="Cash handed over"
            disabled={locked}
            keyboardAnywhere
            enterLabel="Record cash"
            onEnter={() => {
              if (otherCents >= dueCents) choose('CASH', otherCents);
            }}
          />
          <p className="pos-pay-hint">
            {otherCents >= dueCents
              ? `Change due ${money(otherCents - dueCents)}`
              : `Type the cash handed over (at least ${money(dueCents)}).`}
          </p>
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() => {
              setOther(null);
            }}
          >
            Back
          </Button>
        </div>
      ) : (
        <>
          {!delivery && (
            <div className="pos-pay-group" role="group" aria-label="Cash handed over">
              <h3>Cash</h3>
              <div className="pos-pay-buttons">
                <Button
                  size="lg"
                  variant="primary"
                  disabled={locked}
                  loading={busy && press?.tender === 'CASH' && press.tenderedCents === dueCents}
                  onClick={() => {
                    choose('CASH', dueCents);
                  }}
                >
                  Exact {money(dueCents)}
                </Button>
                {suggestions.map((amount) => (
                  <Button
                    key={amount}
                    size="lg"
                    variant="secondary"
                    disabled={locked}
                    loading={busy && press?.tender === 'CASH' && press.tenderedCents === amount}
                    onClick={() => {
                      choose('CASH', amount);
                    }}
                  >
                    {money(amount)}
                  </Button>
                ))}
                <Button
                  size="lg"
                  variant="secondary"
                  disabled={locked}
                  onClick={() => {
                    setOther('');
                  }}
                >
                  Other amount
                </Button>
              </div>
            </div>
          )}
          <div className="pos-pay-group" role="group" aria-label="Credit card">
            <h3>Credit card</h3>
            <div className="pos-pay-buttons pos-pay-credit">
              <Button
                size="lg"
                variant={delivery ? 'primary' : 'secondary'}
                disabled={locked}
                loading={busy && press?.tender === 'CREDIT'}
                onClick={() => {
                  choose('CREDIT');
                }}
              >
                Credit
              </Button>
            </div>
            <p className="pos-pay-hint">
              Charge {money(dueCents)} on the card terminal first, then press Credit.
              {delivery ? ' Cash for a delivery is collected by the driver.' : ''}
            </p>
          </div>
        </>
      )}
    </Sheet>
  );
}
