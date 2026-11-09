import type { CardAttention, CardReaderStatus, CheckoutStatus } from '@cassidys/contracts';
import { request } from './request';

export type { CardAttention, CardReaderStatus, CheckoutStatus } from '@cassidys/contracts';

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
