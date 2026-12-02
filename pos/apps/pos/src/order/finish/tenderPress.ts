import { useCallback, useRef, useState } from 'react';
import {
  ApiError,
  idempotencyKey,
  recordCustomerCredit,
  recordTender,
  type RecordCustomerCreditRequest,
  type RecordedCustomerCreditResult,
  type RecordTenderRequest,
  type RecordedTenderResult,
} from '../../api';
import { describeCreditError } from '../../api/errors';
import { approvalChallenge, overridable } from '../OverrideSheet';

/**
 * One press of Cash or Credit (M6-T06, ADR-0014): its idempotency key and the whole record,
 * so asking again can only send the same thing. Shared by the payment sheet and the Finish
 * & pay sheet (wave 17), so both record a payment by the same rules.
 */
export interface TenderPress {
  key: string;
  body: RecordTenderRequest;
}

/** A new press: a fresh key. A retry of the same press keeps its key and body. */
export function newTenderPress(body: RecordTenderRequest): TenderPress {
  return { key: idempotencyKey(), body };
}

/**
 * ADR-0019: one press of "Use" on the customer's credit. The first request goes without an
 * approval (the hub answers that a manager's PIN is needed); the approved request is a NEW
 * press with a key of its own (`approvedCreditPress`). Each is sent again only unchanged, with
 * its own key, after a lost reply.
 */
export interface CreditPress {
  key: string;
  credit: RecordCustomerCreditRequest;
  /** The change the hub asked a manager to approve (its 403). Kept on screen, never sent. */
  challenge?: string | undefined;
}

/** A press of either kind. */
export type AnyPress = TenderPress | CreditPress;

export const isCreditPress = (press: AnyPress): press is CreditPress => 'credit' in press;

/** The first request for a payment by credit: a fresh key, no approval. */
export function newCreditPress(credit: RecordCustomerCreditRequest): CreditPress {
  return { key: idempotencyKey(), credit };
}

/** The same press, remembering the change the hub asked a manager to approve. */
export function withChallenge(press: CreditPress, challenge: string | undefined): CreditPress {
  return { ...press, challenge };
}

/**
 * THE KEY RULE (ADR-0019): the hub keeps the answer to a key (the first one's is "a PIN is
 * needed") and refuses a key that comes back with another body. The approved request is
 * therefore a new request with a NEW key, the same payment and the approval.
 */
export function approvedCreditPress(press: CreditPress, overrideId: string): CreditPress {
  return {
    key: idempotencyKey(),
    credit: { ...press.credit, overrideId },
    challenge: press.challenge,
  };
}

/** The hub looked at the request and said no: nothing was recorded. Anything else is unknown. */
export const tenderRefused = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code.startsWith('TENDER_') ||
    error.code.startsWith('CUSTOMER_CREDIT_') ||
    error.code === 'VALIDATION_FAILED');

export const TENDER_MOVED =
  'Not recorded. The order changed since this screen opened: part of it was paid or it was changed on another terminal. Check what is still due below before taking payment again.';
export const TENDER_KEY_REUSED =
  'The hub could not match this press to the one before it (someone else may have signed in). Check what is still due below before taking payment again.';
export const TENDER_ORDER_UNAVAILABLE =
  'This order is already paid or closed: check the order before taking any payment.';

/**
 * The hub turned the request away before looking at it: the session ended (401) or this
 * sign-in may not record payments (403). This request recorded nothing; a press sent
 * before it with no answer may still have been recorded.
 */
export const tenderDenied = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);

export const TENDER_SIGNED_OUT =
  'Not recorded: your sign-in ended. Sign in again, then record the payment with Pay.';
export const TENDER_FORBIDDEN =
  'Not recorded: this sign-in may not record payments. Ask a manager to record it with Pay.';

/** What a 401 or 403 means for the cashier. */
export function deniedText(error: ApiError): string {
  return error.status === 401 ? TENDER_SIGNED_OUT : TENDER_FORBIDDEN;
}

/** What a clear refusal means for the cashier, in the payment sheet's words. */
export function refusalText(error: ApiError): string {
  return error.code === 'TENDER_CONFLICT' || error.code === 'TENDER_AMOUNT_MISMATCH'
    ? TENDER_MOVED
    : error.code === 'TENDER_KEY_REUSED'
      ? TENDER_KEY_REUSED
      : error.code === 'TENDER_ORDER_UNAVAILABLE'
        ? TENDER_ORDER_UNAVAILABLE
        : error.message;
}

export const CREDIT_IN_USE =
  "This order used another customer's credit before. Pay the rest by Cash or Credit.";
export const CREDIT_NEEDS_CUSTOMER =
  'Not recorded: customer credit needs a customer from the file on the order. Pay by Cash or Credit.';
export const CREDIT_APPROVAL_SPENT =
  "Not recorded: the manager's approval ran out before it was used. A manager's PIN is needed again.";

/**
 * A clear refusal of a payment, in the payment sheet's words, with the refusals that only a
 * payment by customer credit can get (ADR-0019). `customer`: the name the screen shows.
 */
export function paymentRefusalText(error: ApiError, customer?: string): string {
  switch (error.code) {
    case 'CUSTOMER_CREDIT_SHORT':
      return `Not recorded. ${describeCreditError(error, customer) ?? error.message}`;
    case 'CUSTOMER_CREDIT_NEEDS_CUSTOMER':
      return CREDIT_NEEDS_CUSTOMER;
    case 'CUSTOMER_CREDIT_IN_USE':
      return CREDIT_IN_USE;
    case 'TENDER_APPROVAL_SPENT':
      return CREDIT_APPROVAL_SPENT;
    default:
      return refusalText(error);
  }
}

export type TenderOutcome =
  | { kind: 'recorded'; saved: RecordedTenderResult }
  /** The hub said no: nothing was recorded; a new press may be made from the hub's balance. */
  | { kind: 'refused'; error: ApiError }
  /** Signed out or not allowed: this request recorded nothing (see `tenderDenied`). */
  | { kind: 'denied'; error: ApiError }
  /** No answer, a hub error: the record may exist. Only the same press again. */
  | { kind: 'unknown'; error: unknown }
  /** Another press is still on its way: this one was not sent. */
  | { kind: 'busy' };

/** What became of a press of customer credit (ADR-0019). */
export type CreditOutcome =
  | { kind: 'recorded'; saved: RecordedCustomerCreditResult }
  /** Nothing was written: a manager's PIN approves exactly this payment (the hub's challenge). */
  | { kind: 'approval'; challenge: string | undefined }
  | Exclude<TenderOutcome, { kind: 'recorded' }>;

/**
 * Records presses one at a time, whatever was tapped or typed twice. The caller keeps the
 * press and, after an unknown outcome, sends that same press again (same key, same body).
 * Cash or Credit and customer credit share the one-at-a-time rule.
 */
export function useTenderPress(): {
  busy: boolean;
  /** True while a press is on its way (read synchronously, before any state is set). */
  sending: () => boolean;
  record: (press: TenderPress) => Promise<TenderOutcome>;
  recordCredit: (press: CreditPress) => Promise<CreditOutcome>;
} {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const sending = useCallback(() => inFlight.current, []);
  const record = useCallback(async (press: TenderPress): Promise<TenderOutcome> => {
    if (inFlight.current) return { kind: 'busy' };
    inFlight.current = true;
    setBusy(true);
    try {
      return { kind: 'recorded', saved: await recordTender(press.body, press.key) };
    } catch (error) {
      if (tenderRefused(error)) return { kind: 'refused', error };
      if (tenderDenied(error)) return { kind: 'denied', error };
      return { kind: 'unknown', error };
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);
  const recordCredit = useCallback(async (press: CreditPress): Promise<CreditOutcome> => {
    if (inFlight.current) return { kind: 'busy' };
    inFlight.current = true;
    setBusy(true);
    try {
      return { kind: 'recorded', saved: await recordCustomerCredit(press.credit, press.key) };
    } catch (error) {
      // First: the hub's 403 that a PIN is needed. Nothing was written.
      if (overridable(error) === 'CUSTOMER_CREDIT')
        return { kind: 'approval', challenge: approvalChallenge(error) };
      if (tenderRefused(error)) return { kind: 'refused', error };
      if (tenderDenied(error)) return { kind: 'denied', error };
      return { kind: 'unknown', error };
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, sending, record, recordCredit };
}
