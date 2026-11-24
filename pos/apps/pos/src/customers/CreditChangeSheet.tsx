import { useEffect, useId, useRef, useState } from 'react';
import {
  CUSTOMER_CREDIT_HARD_MAX_CENTS,
  CUSTOMER_CREDIT_REASON_MAX,
  type CustomerCreditChange,
} from '@cassidys/contracts';
import { Button, Numpad, Sheet } from '@cassidys/ui';
import { ApiError, describeError, idempotencyKey } from '../api';
import { grantCustomerCredit, removeCustomerCredit } from '../api/customer-credits';
import { describeCreditError } from '../api/errors';
import { approvalChallenge, OverrideSheet, overridable } from '../order/OverrideSheet';
import { money } from '../order/menuView';

export type CreditChangeMode = 'add' | 'remove';

export interface CreditChangeSheetProps {
  mode: CreditChangeMode;
  customerId: string;
  /** The customer's name as the file has it: shown to the manager, never recorded. */
  customerName: string;
  balanceCents: number;
  /** The hub's limit for one grant (from the read). */
  maxGrantCents: number;
  onDone: (change: CustomerCreditChange) => void;
  onClose: () => void;
}

/** One-tap starters for the reason; the manager can edit what they fill in. */
export const GRANT_STARTERS = ['Wrong order', 'Late order', 'Quality problem'] as const;
export const REMOVE_STARTERS = ['Given by mistake', 'Given twice'] as const;

/**
 * One request to the hub: sent again unchanged, with the same key, until it is answered. The
 * request that carries the manager's approval is a NEW request with a key of its own: the hub
 * keeps the answer to a key (the first one's is "a PIN is needed") and refuses a key that
 * comes back with another body.
 */
interface Press {
  key: string;
  cents: number;
  reason: string;
  overrideId?: string | undefined;
}

/** The hub asked for a manager's PIN; `overLimit` when the amount is above its usual limit. */
interface Approval {
  challenge: string | undefined;
  overLimit: boolean;
  maxGrantCents: number;
}

/** The 403's own word on the limit (owner, 2026-11-24: "limit $100 or custom with manager code"). */
function limitDetails(
  error: unknown,
  fallback: number,
): Pick<Approval, 'overLimit' | 'maxGrantCents'> {
  const details = (error instanceof ApiError ? error.details : undefined) as
    { overLimit?: unknown; maxGrantCents?: unknown } | undefined;
  const max = details?.maxGrantCents;
  return {
    overLimit: details?.overLimit === true,
    maxGrantCents: typeof max === 'number' && Number.isInteger(max) && max > 0 ? max : fallback,
  };
}

const NO_ANSWER =
  'The hub did not answer, so it is not known whether this was saved. Press Try again: it is never saved twice.';

/**
 * Add credit to a customer's file, or take some off (ADR-0019; owner, 2026-11-24: "Manager
 * password approves credit, selects dollar amount"). The amount and the reason come first,
 * then the manager's PIN for exactly that amount: the hub asks for it every time, whoever is
 * signed in, and the approved request then goes with a key of its own. The amount is whole
 * cents from the pad's digits, never a float.
 */
export function CreditChangeSheet({
  mode,
  customerId,
  customerName,
  balanceCents,
  maxGrantCents,
  onDone,
  onClose,
}: CreditChangeSheetProps) {
  const adding = mode === 'add';
  const [digits, setDigits] = useState('');
  const [reason, setReason] = useState('');
  const [press, setPress] = useState<Press | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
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
  const hintId = useId();
  const problemId = useId();
  const overId = useId();

  // Digits of cents, as every amount pad in the app: "1210" is $12.10, exactly.
  const amountCents = digits === '' ? 0 : Number(digits);
  // A grant above the hub's usual limit is allowed with a manager's PIN, up to the hard maximum
  // (owner, 2026-11-24); a removal never goes past the balance.
  const limit = adding
    ? CUSTOMER_CREDIT_HARD_MAX_CENTS
    : Math.min(balanceCents, CUSTOMER_CREDIT_HARD_MAX_CENTS);
  const tooMuch = amountCents > limit;
  const aboveUsual = adding && !tooMuch && amountCents > maxGrantCents;
  const reasonText = reason.trim();
  const ready = amountCents > 0 && !tooMuch && reasonText !== '';
  const locked = busy || press !== null;
  const starters = adding ? GRANT_STARTERS : REMOVE_STARTERS;
  const amount = money(amountCents);

  const send = async (next: Press) => {
    if (sending.current) return;
    sending.current = true;
    setPress(next);
    setBusy(true);
    setProblem(null);
    try {
      const body = {
        cents: next.cents,
        reason: next.reason,
        ...(next.overrideId === undefined ? {} : { overrideId: next.overrideId }),
      };
      const change = adding
        ? await grantCustomerCredit(customerId, body, next.key)
        : await removeCustomerCredit(customerId, body, next.key);
      if (mounted.current) onDone(change);
    } catch (error) {
      if (!mounted.current) return;
      if (overridable(error) === 'CUSTOMER_CREDIT') {
        // Nothing was written: the manager approves, then it goes again as a new request.
        setApproval({
          challenge: approvalChallenge(error),
          ...limitDetails(error, maxGrantCents),
        });
        return;
      }
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        !error.retryable &&
        error.status !== 401
      ) {
        // A definite refusal: nothing was saved, the amount or reason can be changed.
        setPress(null);
        setProblem(describeCreditError(error, customerName) ?? describeError(error));
      } else if (error instanceof ApiError) {
        setProblem(error.status === 401 ? describeError(error) : NO_ANSWER);
      } else {
        setPress(null);
        setProblem(describeError(error));
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const hint = tooMuch
    ? adding
      ? `The most one credit can be is ${money(limit)}.`
      : `${customerName} has ${money(balanceCents)} credit on file: no more than that can come off.`
    : amountCents === 0
      ? 'Type the amount.'
      : reasonText === ''
        ? 'Write the reason, or tap one.'
        : adding
          ? `A manager's PIN approves ${amount} credit for ${customerName}.`
          : `A manager's PIN approves taking ${amount} off ${customerName}'s credit.`;

  return (
    <Sheet
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={adding ? 'Add credit' : 'Remove credit'}
      size="lg"
      dismissOnBackdrop={false}
      actions={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={onClose}>
            Back
          </Button>
          {press !== null && !busy && approval === null ? (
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
              variant={adding ? 'primary' : 'danger'}
              disabled={!ready || locked}
              loading={busy}
              aria-describedby={hintId}
              onClick={() => {
                // The limit is checked here, before any PIN is asked for.
                if (!ready) return;
                void send({ key: idempotencyKey(), cents: amountCents, reason: reasonText });
              }}
            >
              Continue
            </Button>
          )}
        </>
      }
    >
      <p className="pos-credit-for">
        {customerName} · Credit on file: <strong>{money(balanceCents)}</strong>
      </p>
      {problem !== null && (
        <p id={problemId} className="pos-banner pos-banner-error" role="alert">
          {problem}
        </p>
      )}
      <div className="pos-credit-change">
        <div
          role="group"
          aria-label="Amount"
          aria-describedby={aboveUsual ? `${hintId} ${overId}` : hintId}
        >
          <Numpad
            value={digits}
            onChange={setDigits}
            maxLength={6}
            label="Amount keys"
            display={amount}
            displayLabel={adding ? 'Amount of credit' : 'Amount to take off'}
            disabled={locked}
          />
        </div>
        <div className="pos-credit-reason">
          {/* Beside the amount, not above the pad: there it pushed the pad's bottom row
              off the sheet at 1024x768. */}
          {!adding && balanceCents > 0 && (
            <Button
              variant="secondary"
              disabled={locked}
              onClick={() => {
                setDigits(String(balanceCents));
              }}
            >
              All of it {money(balanceCents)}
            </Button>
          )}
          <label className="pos-field">
            <span>Reason</span>
            <input
              className="pos-input"
              value={reason}
              maxLength={CUSTOMER_CREDIT_REASON_MAX}
              required
              disabled={locked}
              aria-invalid={amountCents > 0 && reasonText === '' ? true : undefined}
              aria-describedby={problem === null ? hintId : `${hintId} ${problemId}`}
              onChange={(event) => {
                setReason(event.target.value);
              }}
            />
          </label>
          <div className="pos-credit-starters" role="group" aria-label="Reasons">
            {starters.map((starter) => (
              <Button
                key={starter}
                variant="secondary"
                aria-pressed={reasonText === starter}
                disabled={locked}
                onClick={() => {
                  setReason(starter);
                }}
              >
                {starter}
              </Button>
            ))}
          </div>
          {/* Always there, so the buttons under it do not move. */}
          <p
            id={hintId}
            className={tooMuch ? 'pos-credit-hint pos-error' : 'pos-credit-hint'}
            role={tooMuch ? 'alert' : undefined}
          >
            {hint}
          </p>
          {/* Beside the pad, not under it: under it the sheet cut it off at 1024x768. */}
          {aboveUsual && (
            <p id={overId} className="pos-credit-over" role="status">
              Above the usual {money(maxGrantCents)} limit. A manager's code can approve it.
            </p>
          )}
        </div>
      </div>
      {approval !== null && press !== null && (
        <OverrideSheet
          permission="CUSTOMER_CREDIT"
          // Recorded with the approval: the amount, never the customer's name or the reason.
          what={
            adding
              ? `${money(press.cents)} customer credit`
              : `take ${money(press.cents)} customer credit off the file`
          }
          shown={
            adding
              ? `${money(press.cents)} credit for ${customerName}${
                  approval.overLimit
                    ? ` (above the usual ${money(approval.maxGrantCents)} limit)`
                    : ''
                }`
              : `Take ${money(press.cents)} off ${customerName}'s credit`
          }
          challenge={approval.challenge}
          onApproved={(overrideId) => {
            setApproval(null);
            // The approval makes it a new request for the hub: its own key, kept for every
            // "Try again" of this approved request.
            void send({ ...press, key: idempotencyKey(), overrideId });
          }}
          onClose={() => {
            // Nothing was written (the hub only asked): the amount can be changed again.
            setApproval(null);
            setPress(null);
          }}
        />
      )}
    </Sheet>
  );
}
