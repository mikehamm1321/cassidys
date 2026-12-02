import { SalesReportSchema, type SalesReport, type SalesReportSection } from '@cassidys/contracts';
import { useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { request } from './menu-admin';
import {
  addDaysTo,
  businessDayOf,
  getShopTime,
  setShopTime,
  subscribeShopTime,
  type ShopTime,
} from '../model/shop-time';

/** The hub's sales report (M9-T07, REPORTS_VIEW) for business dates `from`–`to`. */
export async function getSalesReport(from: string, to: string): Promise<SalesReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return SalesReportSchema.parse(await request<unknown>('GET', `/v1/reports/sales?${query}`));
}

/** One section as CSV text, as the hub names and formats it. */
export async function getSalesCsv(
  section: SalesReportSection,
  from: string,
  to: string,
): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/sales/${section}.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** M9-T06: the ProfitPlus sales file (docs/specifications/PROFITPLUS_EXPORT.md). */
export async function getProfitPlusCsv(from: string, to: string): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/profitplus.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** M9-T10: the daily sales journal for the bookkeeper (QuickBooks Online layout). */
export async function getJournalCsv(from: string, to: string): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/journal.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** Hands the CSV to the browser as a download (the hub needs the staff headers, so no plain link). */
export function saveCsv(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * The business date an instant belongs to, on the shop's clock and cutoff as the hub reported
 * them (model/shop-time.ts): 1 AM on Saturday is still Friday, whatever zone this PC is set to.
 */
export function businessDate(now: Date, shop: ShopTime = getShopTime()): string {
  return businessDayOf(now, shop.timeZone, shop.businessDayCutoff);
}

/** A business date `days` earlier or later (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  return addDaysTo(date, days);
}

/**
 * Read the shop's time zone and cutoff from the hub (GET /v1/health, public) into
 * model/shop-time.ts. Until it answers, or if it cannot, the hub's own defaults stand.
 */
export async function loadShopTime(): Promise<ShopTime> {
  const health = await request<unknown>('GET', '/v1/health');
  const location =
    typeof health === 'object' && health !== null && 'location' in health
      ? (health.location as Record<string, unknown> | null)
      : null;
  if (location !== null && typeof location === 'object') {
    setShopTime({
      ...(typeof location['timeZone'] === 'string' ? { timeZone: location['timeZone'] } : {}),
      ...(typeof location['businessDayCutoff'] === 'string'
        ? { businessDayCutoff: location['businessDayCutoff'] }
        : {}),
      ...(typeof location['name'] === 'string' ? { name: location['name'] } : {}),
    });
  }
  return getShopTime();
}

/** The shop's zone and cutoff for a screen; asks the hub once per session. */
export function useShopTime(): ShopTime {
  useQuery({
    queryKey: ['shop-time'],
    queryFn: loadShopTime,
    staleTime: Infinity,
    retry: false,
  });
  return useSyncExternalStore(subscribeShopTime, getShopTime, getShopTime);
}
