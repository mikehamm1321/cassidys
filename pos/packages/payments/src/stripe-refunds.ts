import type Stripe from 'stripe';
import { RefundCommandSchema, type RefundCommand, type RefundResult } from '@cassidys/contracts';
import { StripeBoundaryError } from './stripe-boundary';
import type { CheckoutRequest } from './provider';

/**
 * M6-T09: Stripe refunds for this hub's own Terminal captures. Pure helpers: the transport
 * makes the calls, the hub saves the command and every receipt. Nothing here books money.
 */
export const STRIPE_REFUND_VERSION = 'stripe-refunds/2026-10-28.endive/v1';

function mismatch(): never {
  throw new StripeBoundaryError('RESPONSE_MISMATCH');
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return mismatch();
  return value as Record<string, unknown>;
}

/** The saved command, checked before any request: the account it may act on, its ids. */
export function savedRefund(raw: unknown, accountId: string): RefundCommand {
  const command = RefundCommandSchema.parse(raw);
  const binding = command.intent.binding;
  if (
    command.adapterVersion !== STRIPE_REFUND_VERSION ||
    binding.provider !== 'stripe' ||
    binding.environment !== 'TEST' ||
    binding.accountId !== accountId ||
    !/^pi_[A-Za-z0-9]+$/.test(command.paymentRef) ||
    !/^tml_[A-Za-z0-9]+$/.test(binding.terminalLocationId) ||
    !/^tmr_[A-Za-z0-9]+$/.test(binding.readerId)
  )
    throw new StripeBoundaryError('INVALID_INPUT');
  return command;
}

/** The original checkout as the boundary decodes its PaymentIntent (metadata, amounts). */
export function originalCheckout(command: RefundCommand): CheckoutRequest {
  const { intent } = command;
  return {
    key: command.key,
    locationId: command.locationId,
    orderId: intent.orderId,
    attemptId: intent.attemptId,
    readerId: intent.binding.readerId,
    currency: intent.currency,
    baseCents: intent.baseCents,
    tipCents: intent.tipCents,
    captureMode: intent.captureMode,
  };
}

function refundMetadata(command: RefundCommand): Record<string, string> {
  return {
    cassidys_contract: 'v1',
    cassidys_location: command.locationId,
    cassidys_order: command.orderId,
    cassidys_payment: command.paymentId,
    cassidys_refund: command.refundId,
  };
}

/** No customer or card data; the refund's own id rides in metadata so a search can find it. */
export function stripeRefundParams(command: RefundCommand): Stripe.RefundCreateParams {
  return {
    payment_intent: command.paymentRef,
    amount: command.amountCents,
    reason: command.reason === 'CHARGED_TWICE' ? 'duplicate' : 'requested_by_customer',
    metadata: refundMetadata(command),
  };
}

/** Whether a listed refund is this command's (its metadata carries the refund id). */
export function isOwnRefund(raw: unknown, command: RefundCommand): boolean {
  const refund = object(raw);
  const metadata = refund['metadata'];
  if (typeof metadata !== 'object' || metadata === null) return false;
  return (metadata as Record<string, unknown>)['cassidys_refund'] === command.refundId;
}

/** A Stripe Refund, checked against the saved command. Unknown statuses are not guessed. */
export function decodeStripeRefund(raw: unknown, command: RefundCommand): RefundResult {
  const refund = object(raw);
  if (
    refund['object'] !== 'refund' ||
    typeof refund['id'] !== 'string' ||
    !/^re_[A-Za-z0-9]{1,120}$/.test(refund['id']) ||
    refund['currency'] !== 'usd' ||
    refund['amount'] !== command.amountCents ||
    refund['payment_intent'] !== command.paymentRef
  )
    mismatch();
  const metadata = object(refund['metadata']);
  for (const [key, value] of Object.entries(refundMetadata(command)))
    if (metadata[key] !== value) mismatch();
  let state: Extract<RefundResult, { kind: 'REFUND' }>['state'];
  switch (refund['status']) {
    case 'succeeded':
      state = 'SUCCEEDED';
      break;
    case 'pending':
    case 'requires_action':
      state = 'PENDING';
      break;
    case 'failed':
      state = 'FAILED';
      break;
    case 'canceled':
      state = 'CANCELLED';
      break;
    default:
      throw new StripeBoundaryError('UNSUPPORTED_STATE');
  }
  return {
    kind: 'REFUND',
    reference: refund['id'],
    paymentRef: command.paymentRef,
    amountCents: command.amountCents,
    state,
  };
}

/**
 * A refund request Stripe turned down outright (HTTP 400, not an idempotency conflict).
 * Stripe saves no refund for it, and the same key would answer the same: definitive.
 * Anything else (timeouts, 5xx, 409, 429) proves nothing and stays pending.
 */
export function refusedRefund(error: unknown, command: RefundCommand): RefundResult | null {
  if (typeof error !== 'object' || error === null) return null;
  const value = error as Record<string, unknown>;
  if (value['type'] !== 'StripeInvalidRequestError' || value['statusCode'] !== 400) return null;
  const code = value['code'];
  return {
    kind: 'REFUSED',
    paymentRef: command.paymentRef,
    code:
      code === 'charge_already_refunded'
        ? 'ALREADY_REFUNDED'
        : code === 'charge_disputed'
          ? 'DISPUTED'
          : code === 'amount_too_large'
            ? 'AMOUNT_TOO_LARGE'
            : 'OTHER',
  };
}
