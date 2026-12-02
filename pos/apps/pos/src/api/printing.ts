import {
  PrintManagerSchema,
  PrintingHealthSchema,
  ReceiptPrintResultSchema,
  type PrintManagerSnapshot,
  type PrintingHealth,
  type ReceiptPrintResult,
} from '@cassidys/contracts';
import { request } from './request';

export interface PrintAction {
  /** `printed` / `not-needed`: a manager's paper check of an uncertain or failed job. */
  action: 'test' | 'retry' | 'reprint' | 'reroute' | 'printed' | 'not-needed';
  targetId: string;
  reason: string;
  key: string;
}
/**
 * Print the customer receipt of one order on this terminal's receipt printer. The hub builds
 * it from its own records. `key` identifies one press: the same key prints once.
 */
export async function printReceipt(
  orderId: string,
  copy: boolean,
  key: string,
): Promise<ReceiptPrintResult> {
  return ReceiptPrintResultSchema.parse(
    await request('POST', `/v1/orders/${encodeURIComponent(orderId)}/receipt`, {
      body: { copy },
      headers: { 'idempotency-key': key },
    }),
  );
}
export async function getPrintManager(): Promise<PrintManagerSnapshot> {
  return PrintManagerSchema.parse(await request('GET', '/v1/printing'));
}
export async function getPrintingHealth(signal?: AbortSignal): Promise<PrintingHealth> {
  return PrintingHealthSchema.parse(
    await request('GET', '/v1/printing/health', signal ? { signal } : {}),
  );
}
export function printAction(input: PrintAction): Promise<{ jobId: string }> {
  if (input.action === 'printed' || input.action === 'not-needed')
    return request('POST', `/v1/printing/jobs/${input.targetId}/check`, {
      body: {
        reason: input.reason,
        outcome: input.action === 'printed' ? 'PRINTED' : 'NOT_NEEDED',
      },
      headers: { 'idempotency-key': input.key },
    });
  return request(
    'POST',
    `/v1/printing/${input.action === 'test' ? 'printers' : 'jobs'}/${input.targetId}/${input.action}`,
    {
      body: { reason: input.reason },
      headers: { 'idempotency-key': input.key },
    },
  );
}
