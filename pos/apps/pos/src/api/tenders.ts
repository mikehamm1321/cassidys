import {
  RecordCustomerCreditRequestSchema,
  RecordedCustomerCreditResultSchema,
  type CompleteTicketRequest,
  type CompletedTicketResult,
  type OrderTenders,
  type RecordCustomerCreditRequest,
  type RecordedCustomerCreditResult,
  type RefundTenderRequest,
  type RefundedTenderResult,
  type RecordTenderRequest,
  type RecordedTenderResult,
  type UndoTenderRequest,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import { ApiError, request } from './request';

export type {
  RecordCustomerCreditRequest,
  RecordedCustomerCreditResult,
  RecordTenderRequest,
  RecordedTenderResult,
} from '@cassidys/contracts';

/**
 * Note 12 (owner, 2026-11-25): Complete ticket. The payment (when named) and the order
 * completed, in one step on the hub. `key` identifies one press: asking again with it
 * answers the saved result, never a second payment.
 */
export function completeTicket(
  body: CompleteTicketRequest,
  key: string,
): Promise<CompletedTicketResult> {
  return request<CompletedTicketResult>('POST', '/v1/tenders/complete-ticket', {
    body,
    headers: { 'idempotency-key': key },
  });
}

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

/**
 * Pay an order with the credit on its customer's file (ADR-0019, CUSTOMER_CREDITS.md §5).
 * `dueCents` is always sent. Without `overrideId` the hub answers 403 PERMISSION_DENIED
 * (CUSTOMER_CREDIT, overridable, with the challenge): a manager's PIN approves it, and the
 * approved request is a NEW request with a key of its own. `key` identifies one request:
 * asking again with the same key and body returns the saved answer, never a second payment.
 *
 * The body is checked against the contract before it leaves (whole cents, never more than
 * the balance due): a body that fails is refused here as VALIDATION_FAILED and never sent.
 */
export async function recordCustomerCredit(
  credit: RecordCustomerCreditRequest,
  key: string,
): Promise<RecordedCustomerCreditResult> {
  const checked = RecordCustomerCreditRequestSchema.safeParse(credit);
  if (!checked.success)
    throw new ApiError(400, 'VALIDATION_FAILED', 'The amount is not right. Nothing was recorded.');
  return RecordedCustomerCreditResultSchema.parse(
    await request('POST', '/v1/tenders/customer-credit', {
      body: checked.data,
      headers: { 'idempotency-key': key },
    }),
  );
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
