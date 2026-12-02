import {
  CorrectedTenderResultSchema,
  OrderTendersSchema,
  TenderCorrectionPageSchema,
  type CorrectTenderRequest,
} from '@cassidys/contracts';
import { request } from './menu-admin';

export async function getCorrectablePayments(date: string, after?: string) {
  const query = new URLSearchParams({ date, ...(after === undefined ? {} : { after }) });
  return TenderCorrectionPageSchema.parse(
    await request<unknown>('GET', `/v1/reports/daily-close/tenders?${query.toString()}`),
  );
}
export async function getPaymentHistory(orderId: string) {
  return OrderTendersSchema.parse(await request<unknown>('GET', `/v1/orders/${orderId}/tenders`));
}
export async function correctPayment(command: CorrectTenderRequest, key: string) {
  return CorrectedTenderResultSchema.parse(
    await request<unknown>('POST', '/v1/tenders/correct', {
      body: JSON.stringify(command),
      headers: { 'idempotency-key': key },
    }),
  );
}
