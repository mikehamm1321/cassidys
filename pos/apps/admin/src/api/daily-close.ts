import {
  BusinessDayReviewSchema,
  BusinessDayCloseSchema,
  type CloseBusinessDayRequest,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** Omitting date lets the hub choose today using the shop's time zone and cutoff. */
export async function getDailyClose(date?: string) {
  const query = date === undefined ? '' : `?${new URLSearchParams({ date }).toString()}`;
  return BusinessDayReviewSchema.parse(
    await request<unknown>('GET', `/v1/business-days/review${query}`),
  );
}
export async function closeBusinessDay(command: CloseBusinessDayRequest, key: string) {
  return BusinessDayCloseSchema.parse(
    await request<unknown>('POST', '/v1/business-days/close', {
      body: JSON.stringify(command),
      headers: { 'idempotency-key': key },
    }),
  );
}
