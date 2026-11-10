import { DailyClosePreviewSchema, type DailyClosePreview } from '@cassidys/contracts';
import { request } from './menu-admin';

/** Omitting date lets the hub choose today using the shop's time zone and cutoff. */
export async function getDailyClose(date?: string): Promise<DailyClosePreview> {
  const query = date === undefined ? '' : `?${new URLSearchParams({ date }).toString()}`;
  return DailyClosePreviewSchema.parse(
    await request<unknown>('GET', `/v1/reports/daily-close${query}`),
  );
}
