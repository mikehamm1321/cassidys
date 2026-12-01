import {
  BusinessDayReviewSchema,
  BusinessDayCloseSchema,
  HeldMoneyKeptSchema,
  TillSchema,
  type CloseBusinessDayRequest,
  type KeepHeldMoneyRequest,
  type SaveTillRequest,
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
/** Q-84: "the shop kept this money" on a cancelled order; the hub returns the first mark again. */
export async function keepHeldMoney(orderId: string, body: KeepHeldMoneyRequest, key: string) {
  return HeldMoneyKeptSchema.parse(
    await request<unknown>(
      'POST',
      `/v1/business-days/held-payments/${encodeURIComponent(orderId)}/acknowledge`,
      { body: JSON.stringify(body), headers: { 'idempotency-key': key } },
    ),
  );
}
/**
 * RPT-S4: the day's opening and closing till, saved over the version the manager saw. A retry
 * of an unanswered save reuses its key, so the hub answers it once.
 */
export async function saveTill(body: SaveTillRequest, key: string) {
  return TillSchema.parse(
    await request<unknown>('PUT', '/v1/business-days/till', {
      body: JSON.stringify(body),
      headers: { 'idempotency-key': key },
    }),
  );
}
