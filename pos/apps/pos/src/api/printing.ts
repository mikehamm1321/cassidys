import {
  PrintManagerSchema,
  PrintingHealthSchema,
  type PrintManagerSnapshot,
  type PrintingHealth,
} from '@cassidys/contracts';
import { request } from './request';

export interface PrintAction {
  action: 'test' | 'retry' | 'reprint' | 'reroute';
  targetId: string;
  reason: string;
  key: string;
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
  return request(
    'POST',
    `/v1/printing/${input.action === 'test' ? 'printers' : 'jobs'}/${input.targetId}/${input.action}`,
    {
      body: { reason: input.reason },
      headers: { 'idempotency-key': input.key },
    },
  );
}
