import type {
  CardAttention,
  CardCheckResult,
  CardReaderStatus,
  CardRefundRequest,
  CardRefundStatus,
  CheckoutStatus,
  OrderCardRefunds,
  ReaderReleaseResult,
} from '@cassidys/contracts';
import { request } from './request';

export type {
  CardAttention,
  CardCheckResult,
  ReaderReleaseResult,
  CardReaderStatus,
  CardRefundRequest,
  CardRefundStatus,
  CheckoutStatus,
  OrderCardRefunds,
  RefundReason,
} from '@cassidys/contracts';

/**
 * Card checkout on the hub (M6-T05). The terminal names the order, the revision it saw
 * and its own attempt id; the hub computes the amount, drives the reader and reports a
 * durable status. Nothing here is queued offline: a card payment needs the hub and
 * the internet right now (ADR-0009 cash-only fallback).
 */
export function startCardCheckout(
  attemptId: string,
  orderId: string,
  expectedRevision: number,
): Promise<CheckoutStatus> {
  return request<CheckoutStatus>('POST', '/v1/card-checkouts', {
    idempotent: true,
    body: { attemptId, orderId, expectedRevision },
  });
}

export function getCardCheckout(attemptId: string): Promise<CheckoutStatus> {
  return request<CheckoutStatus>('GET', `/v1/card-checkouts/${encodeURIComponent(attemptId)}`);
}

export async function orderCardCheckouts(orderId: string): Promise<CheckoutStatus[]> {
  const res = await request<{ checkouts: CheckoutStatus[] }>(
    'GET',
    `/v1/orders/${encodeURIComponent(orderId)}/card-checkouts`,
  );
  return res.checkouts;
}

/** Present the same card intent again after a decline the cashier saw (generation). */
export function retryCardCheckout(
  attemptId: string,
  generation: number,
): Promise<{ retried: boolean; status: CheckoutStatus }> {
  return request<{ retried: boolean; status: CheckoutStatus }>(
    'POST',
    `/v1/card-checkouts/${encodeURIComponent(attemptId)}/retry`,
    { idempotent: true, body: { generation } },
  );
}

export function cancelCardCheckout(attemptId: string): Promise<CheckoutStatus> {
  return request<CheckoutStatus>(
    'POST',
    `/v1/card-checkouts/${encodeURIComponent(attemptId)}/cancel`,
    { idempotent: true, body: {} },
  );
}

/** The card reader for the header light (M6-T05d); the hub caches its Stripe read. */
export function getCardReader(signal?: AbortSignal): Promise<CardReaderStatus> {
  return request<CardReaderStatus>('GET', '/v1/card-reader', signal ? { signal } : {});
}

/** Card payments that need a manager (M6-T10a; PAYMENT_REVIEW). Read-only. */
export function getCardAttention(): Promise<CardAttention> {
  return request<CardAttention>('GET', '/v1/card-attention');
}

/**
 * Card refunds (M6-T09). The terminal names the payment, the amount and why; the hub refunds
 * through Stripe and books it once Stripe confirms. Each call is a new request key: a retry
 * with a manager approval is a different request (the same refund id, the approval added).
 */
export function startCardRefund(body: CardRefundRequest): Promise<CardRefundStatus> {
  return request<CardRefundStatus>('POST', '/v1/card-refunds', { idempotent: true, body });
}

export function getCardRefund(refundId: string): Promise<CardRefundStatus> {
  return request<CardRefundStatus>('GET', `/v1/card-refunds/${encodeURIComponent(refundId)}`);
}

/** The order's card payments, what is left to refund on each, and its refunds. */
export function orderCardRefunds(orderId: string): Promise<OrderCardRefunds> {
  return request<OrderCardRefunds>('GET', `/v1/orders/${encodeURIComponent(orderId)}/card-refunds`);
}

/** Refunds still waiting on Stripe, and those that failed today (PAYMENT_REVIEW). */
export async function getCardRefundAttention(): Promise<CardRefundStatus[]> {
  return (await request<{ refunds: CardRefundStatus[] }>('GET', '/v1/card-refund-attention'))
    .refunds;
}

/**
 * Manager tools for a stuck card payment (M6-T10b; PAYMENT_REVIEW). Each asks the hub to
 * look at Stripe or the reader now and act on what it finds; nothing is marked by hand.
 */
export function reconcileCardCheckout(attemptId: string): Promise<CardCheckResult> {
  return request<CardCheckResult>(
    'POST',
    `/v1/card-checkouts/${encodeURIComponent(attemptId)}/reconcile`,
    { idempotent: true, body: {} },
  );
}

export function releaseCardReader(attemptId: string): Promise<ReaderReleaseResult> {
  return request<ReaderReleaseResult>(
    'POST',
    `/v1/card-checkouts/${encodeURIComponent(attemptId)}/release-reader`,
    { idempotent: true, body: {} },
  );
}

export function reconcileCardRefund(refundId: string): Promise<CardRefundStatus> {
  return request<CardRefundStatus>(
    'POST',
    `/v1/card-refunds/${encodeURIComponent(refundId)}/reconcile`,
    { idempotent: true, body: {} },
  );
}
