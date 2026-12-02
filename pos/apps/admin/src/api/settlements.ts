import {
  SettlementDaySchema,
  SettlementRangeSchema,
  type EnterSettlementRequest,
  type ImportSettlementRequest,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** M6-T13: card settlement days. Omitting the dates lets the hub pick the last 14 days. */
export async function getSettlementRange(from?: string, to?: string) {
  const params = new URLSearchParams();
  if (from !== undefined) params.set('from', from);
  if (to !== undefined) params.set('to', to);
  const query = params.size === 0 ? '' : `?${params.toString()}`;
  return SettlementRangeSchema.parse(await request<unknown>('GET', `/v1/settlements${query}`));
}

export async function getSettlementDay(date: string) {
  return SettlementDaySchema.parse(
    await request<unknown>('GET', `/v1/settlements/${encodeURIComponent(date)}`),
  );
}

export async function enterSettlement(date: string, body: EnterSettlementRequest, key: string) {
  return SettlementDaySchema.parse(
    await request<unknown>('POST', `/v1/settlements/${encodeURIComponent(date)}`, {
      body: JSON.stringify(body),
      headers: { 'idempotency-key': key },
    }),
  );
}

export async function importSettlement(date: string, body: ImportSettlementRequest, key: string) {
  return SettlementDaySchema.parse(
    await request<unknown>('POST', `/v1/settlements/${encodeURIComponent(date)}/import`, {
      body: JSON.stringify(body),
      headers: { 'idempotency-key': key },
    }),
  );
}
