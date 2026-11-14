import { useCallback, useRef, useState } from 'react';
import {
  ApiError,
  idempotencyKey,
  recordTender,
  type RecordTenderRequest,
  type RecordedTenderResult,
} from '../../api';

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

/** The hub looked at the request and said no: nothing was recorded. Anything else is unknown. */
export const tenderRefused = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code.startsWith('TENDER_') || error.code === 'VALIDATION_FAILED');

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

/**
 * Records presses one at a time, whatever was tapped or typed twice. The caller keeps the
 * press and, after an unknown outcome, sends that same press again (same key, same body).
 */
export function useTenderPress(): {
  busy: boolean;
  /** True while a press is on its way (read synchronously, before any state is set). */
  sending: () => boolean;
  record: (press: TenderPress) => Promise<TenderOutcome>;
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
  return { busy, sending, record };
}
