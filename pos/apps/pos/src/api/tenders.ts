import type {
  OrderTenders,
  RefundTenderRequest,
  RefundedTenderResult,
  RecordTenderRequest,
  RecordedTenderResult,
  UndoTenderRequest,
  UndoneTenderResult,
} from '@cassidys/contracts';
import { request } from './request';

export type { RecordTenderRequest, RecordedTenderResult } from '@cassidys/contracts';

/**
 * Record how an order was paid (M6-T06, ADR-0014): cash at the counter, or a card charged
 * on the shop's own card terminal. The hub charges nothing. `key` identifies one press:
 * asking again with the same key returns the saved record, never a second one.
 */
export function recordTender(
  body: RecordTenderRequest,
  key: string,
): Promise<RecordedTenderResult> {
  return request<RecordedTenderResult>('POST', '/v1/tenders', {
    body,
    headers: { 'idempotency-key': key },
  });
}

/** What was recorded as paid on one order (M6-T06b). */
export function getOrderTenders(orderId: string): Promise<OrderTenders> {
  // A hub from before M6-T06c sends no refund fields: they read as "none". Not a strict
  // parse, so a field a newer hub adds never blanks the sheet on a terminal not yet reloaded.
  return request<OrderTenders>('GET', `/v1/orders/${encodeURIComponent(orderId)}/tenders`).then(
    (body) => ({
      ...body,
      payments: body.payments.map((p) => {
        const sent = p as Partial<typeof p>;
        return {
          ...p,
          refunds: sent.refunds ?? [],
          refundedCents: sent.refundedCents ?? 0,
          canRefund: sent.canRefund ?? false,
        };
      }),
    }),
  );
}

/**
 * Undo one recorded payment in full (M6-T06b). `key` identifies one press: asking again with
 * the same key and body returns the saved result, never a second undo.
 */
export function undoTender(body: UndoTenderRequest, key: string): Promise<UndoneTenderResult> {
  return request<UndoneTenderResult>('POST', '/v1/tenders/undo', {
    body,
    headers: { 'idempotency-key': key },
  });
}

/**
 * Record money given back on a completed order (M6-T06c). Recorded only: the hub moves no
 * money. `key` identifies one press: the same key and body returns the saved refund.
 */
export function refundTender(
  body: RefundTenderRequest,
  key: string,
): Promise<RefundedTenderResult> {
  return request<RefundedTenderResult>('POST', '/v1/tenders/refund', {
    body,
    headers: { 'idempotency-key': key },
  });
}
