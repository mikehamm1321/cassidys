import Stripe from 'stripe';
import { add, cents } from '@cassidys/domain';
import type { CheckoutRequest, ProviderCheckout } from './provider';

export const STRIPE_API_VERSION = '2026-10-28.endive' as const;
export class StripeBoundaryError extends Error {
  constructor(
    readonly code:
      | 'INVALID_INPUT'
      | 'RESPONSE_MISMATCH'
      | 'UNSUPPORTED_STATE'
      | 'PROVIDER_ACCESS_DENIED'
      | 'KEY_REUSED'
      | 'OUTCOME_UNKNOWN',
  ) {
    super(code);
    this.name = 'StripeBoundaryError';
  }
}
/** No live key/host override. Durable hub operations, not SDK-generated keys,
 * own retries. Construction performs no I/O and proves no provider permissions. */
export function createStripeSandboxClient(key: string): Stripe {
  if (!/^rk(?:cs)?_test_[A-Za-z0-9]+$/.test(key)) throw new StripeBoundaryError('INVALID_INPUT');
  return new Stripe(key, {
    apiVersion: STRIPE_API_VERSION,
    timeout: 10_000,
    maxNetworkRetries: 0,
    telemetry: false,
  });
}

function inputIdentity(value: string): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value.trim() !== value
  )
    throw new StripeBoundaryError('INVALID_INPUT');
}
function validRequest(request: CheckoutRequest): number {
  for (const value of [
    request.key,
    request.locationId,
    request.orderId,
    request.attemptId,
    request.readerId,
  ])
    inputIdentity(value);
  if (
    !['usd'].includes(request.currency) ||
    !['MANUAL', 'AUTOMATIC'].includes(request.captureMode) ||
    !/^tmr_[A-Za-z0-9]+$/.test(request.readerId) ||
    !Number.isSafeInteger(request.baseCents) ||
    request.baseCents <= 0 ||
    !Number.isSafeInteger(request.tipCents) ||
    request.tipCents < 0
  )
    throw new StripeBoundaryError('INVALID_INPUT');
  try {
    const amount = add(cents(request.baseCents), cents(request.tipCents));
    // Stripe USD API bounds, not a shop pricing rule. Zero/small balances need
    // another tender; never silently round the hub's amount up to the API minimum.
    if (amount < 50 || amount > 99_999_999) throw new StripeBoundaryError('INVALID_INPUT');
    return amount;
  } catch {
    throw new StripeBoundaryError('INVALID_INPUT');
  }
}
function metadata(request: CheckoutRequest): Record<string, string> {
  return {
    cassidys_contract: 'v1',
    cassidys_location: request.locationId,
    cassidys_order: request.orderId,
    cassidys_attempt: request.attemptId,
    cassidys_reader: request.readerId,
    cassidys_base_cents: String(request.baseCents),
    cassidys_tip_cents: String(request.tipCents),
  };
}
/** Caller supplies the saved hub allocation; no customer or card data is sent. */
export function stripeCheckoutParams(request: CheckoutRequest): Stripe.PaymentIntentCreateParams {
  const amount = validRequest(request);
  return {
    amount,
    currency: 'usd',
    capture_method: request.captureMode === 'MANUAL' ? 'manual' : 'automatic',
    allowed_payment_method_types: ['card_present'],
    metadata: metadata(request),
  };
}
export interface StripeCheckoutContext {
  /** Bound to the authenticated sandbox configuration, never read from browser/provider metadata. */
  readonly accountId: string;
  readonly terminalLocationId: string;
  readonly reference: string;
  readonly request: CheckoutRequest;
}
export interface StripeCheckoutObservation {
  readonly checkout: ProviderCheckout;
  readonly readerBusyWithOtherIntent: boolean;
}
function mismatch(): never {
  throw new StripeBoundaryError('RESPONSE_MISMATCH');
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return mismatch();
  return value as Record<string, unknown>;
}
function nonnegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return mismatch();
  return value;
}
/**
 * The configured reader's availability (M6-T05d), validated as strictly as checkout reads:
 * the right test-mode reader at the right location, a known status and a known action
 * state. Busy means any reader action is in progress.
 */
export function decodeStripeReaderHealth(
  rawReader: unknown,
  expected: { readerId: string; terminalLocationId: string },
): { status: 'ONLINE' | 'OFFLINE'; busy: boolean } {
  const reader = object(rawReader);
  if (
    reader['object'] !== 'terminal.reader' ||
    reader['id'] !== expected.readerId ||
    reader['livemode'] !== false ||
    reader['location'] !== expected.terminalLocationId ||
    reader['deleted'] === true
  )
    mismatch();
  if (reader['status'] !== 'online' && reader['status'] !== 'offline')
    throw new StripeBoundaryError('UNSUPPORTED_STATE');
  let busy = false;
  if (reader['action'] !== null) {
    const action = object(reader['action']);
    if (
      typeof action['status'] !== 'string' ||
      !['in_progress', 'succeeded', 'failed'].includes(action['status'])
    )
      throw new StripeBoundaryError('UNSUPPORTED_STATE');
    busy = action['status'] === 'in_progress';
  }
  return { status: reader['status'] === 'online' ? 'ONLINE' : 'OFFLINE', busy };
}
export function validateStripeLocation(raw: unknown, expectedId: string): void {
  const location = object(raw);
  if (
    location['object'] !== 'terminal.location' ||
    location['id'] !== expectedId ||
    location['livemode'] !== false ||
    location['deleted'] === true
  )
    mismatch();
}

/** Translate a retrieved PaymentIntent + reader against the durable hub intent.
 * Unknown/mismatched observations must remain reconciliation work, never payment
 * failures or made-up success. This function neither books money nor authorizes a
 * caller. Account authentication and durable event ingestion are separate steps.
 */
export function decodeStripeIntent(rawIntent: unknown, context: StripeCheckoutContext) {
  const { request } = context;
  const amount = validRequest(request);
  if (
    !/^acct_[A-Za-z0-9]+$/.test(context.accountId) ||
    !/^tml_[A-Za-z0-9]+$/.test(context.terminalLocationId) ||
    typeof context.reference !== 'string' ||
    !/^pi_[A-Za-z0-9]+$/.test(context.reference)
  )
    throw new StripeBoundaryError('INVALID_INPUT');
  const intent = object(rawIntent);
  if (
    intent['object'] !== 'payment_intent' ||
    intent['id'] !== context.reference ||
    intent['livemode'] !== false ||
    intent['currency'] !== 'usd' ||
    intent['amount'] !== amount ||
    intent['capture_method'] !== (request.captureMode === 'MANUAL' ? 'manual' : 'automatic')
  )
    mismatch();
  if (
    !Array.isArray(intent['payment_method_types']) ||
    intent['payment_method_types'].length !== 1 ||
    intent['payment_method_types'][0] !== 'card_present'
  )
    mismatch();
  const savedMetadata = object(intent['metadata']);
  for (const [key, value] of Object.entries(metadata(request)))
    if (savedMetadata[key] !== value) mismatch();
  const received = nonnegative(intent['amount_received']),
    capturable = nonnegative(intent['amount_capturable']);
  let state: ProviderCheckout['state'];
  switch (intent['status']) {
    case 'succeeded':
      state = 'CAPTURED';
      break;
    case 'requires_capture':
      state = 'AUTHORIZED';
      break;
    case 'canceled':
      state = 'CANCELLED';
      break;
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
    case 'processing':
      state = 'PENDING';
      break;
    default:
      throw new StripeBoundaryError('UNSUPPORTED_STATE');
  }
  if (
    received !== (state === 'CAPTURED' ? amount : 0) ||
    capturable !== (state === 'AUTHORIZED' ? amount : 0)
  )
    mismatch();
  const lastError = intent['last_payment_error'];
  const declined =
    lastError !== undefined && lastError !== null && object(lastError)['code'] === 'card_declined';
  return { state, capturedCents: received, declined };
}
export function decodeStripeReader(
  rawReader: unknown,
  context: Omit<StripeCheckoutContext, 'reference'> & { reference: string | null },
) {
  const reader = object(rawReader);
  if (
    reader['object'] !== 'terminal.reader' ||
    reader['id'] !== context.request.readerId ||
    reader['livemode'] !== false ||
    reader['location'] !== context.terminalLocationId ||
    reader['deleted'] === true
  )
    mismatch();
  if (reader['status'] !== 'online' && reader['status'] !== 'offline')
    throw new StripeBoundaryError('UNSUPPORTED_STATE');
  let waiting = false,
    ownAction = false,
    other = false,
    declined = false,
    readerUnavailable = false;
  if (reader['action'] !== null) {
    const action = object(reader['action']);
    if (
      typeof action['status'] !== 'string' ||
      !['in_progress', 'succeeded', 'failed'].includes(action['status'])
    )
      throw new StripeBoundaryError('UNSUPPORTED_STATE');
    if (action['type'] === 'process_payment_intent') {
      const processing = object(action['process_payment_intent']);
      if (
        typeof processing['payment_intent'] !== 'string' ||
        !/^pi_[A-Za-z0-9]+$/.test(processing['payment_intent'])
      )
        mismatch();
      if (processing['payment_intent'] === context.reference) {
        ownAction = true;
        waiting = action['status'] === 'in_progress';
        declined = action['status'] === 'failed' && action['failure_code'] === 'card_declined';
        readerUnavailable =
          action['status'] === 'failed' && action['failure_code'] === 'reader_offline';
      } else other = action['status'] === 'in_progress';
    } else {
      // An action for another operation is not approval of this payment. The
      // operation layer must not cancel or replace a busy reader's other work.
      if (typeof action['type'] !== 'string') mismatch();
      other = action['status'] === 'in_progress';
    }
  }
  return {
    ownAction,
    cleared: reader['action'] === null,
    waiting,
    other,
    declined,
    readerUnavailable: reader['status'] === 'offline' || readerUnavailable,
  };
}
export function decodeStripeCheckout(
  rawIntent: unknown,
  rawReader: unknown,
  context: StripeCheckoutContext,
): StripeCheckoutObservation {
  const { request } = context;
  const intent = decodeStripeIntent(rawIntent, context),
    reader = decodeStripeReader(rawReader, context);
  const state = intent.state;
  const lastFailure: ProviderCheckout['lastFailure'] =
    state !== 'PENDING'
      ? null
      : reader.readerUnavailable
        ? 'READER_UNAVAILABLE'
        : intent.declined || reader.declined
          ? 'DECLINED'
          : null;
  return {
    checkout: {
      accountId: context.accountId,
      reference: context.reference,
      locationId: request.locationId,
      orderId: request.orderId,
      attemptId: request.attemptId,
      readerId: request.readerId,
      currency: 'usd',
      baseCents: request.baseCents,
      tipCents: request.tipCents,
      captureMode: request.captureMode,
      state,
      capturedCents: intent.capturedCents,
      readerAction: state === 'PENDING' && reader.waiting ? 'WAITING' : 'IDLE',
      lastFailure,
    },
    readerBusyWithOtherIntent: reader.other,
  };
}

/** Never propagate raw Stripe messages, request payloads, keys, URLs or card details. */
export function stripeFailure(error: unknown): StripeBoundaryError {
  if (error instanceof StripeBoundaryError) return error;
  if (typeof error === 'object' && error !== null) {
    const value = error as Record<string, unknown>;
    if (value['type'] === 'StripeIdempotencyError') return new StripeBoundaryError('KEY_REUSED');
    if (value['statusCode'] === 401 || value['statusCode'] === 403)
      return new StripeBoundaryError('PROVIDER_ACCESS_DENIED');
  }
  // In particular: timeout, 5xx, 409 and malformed provider results do not prove
  // that the operation failed. Keep its saved key/intent pending for reconciliation.
  return new StripeBoundaryError('OUTCOME_UNKNOWN');
}
