import type {
  OrderTenders,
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
  return request<OrderTenders>('GET', `/v1/orders/${encodeURIComponent(orderId)}/tenders`);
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
