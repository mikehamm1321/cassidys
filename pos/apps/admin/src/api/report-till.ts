import { TillReportSchema, type TillReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/**
 * RPT-S4 (owner, 2026-12-01): the till of each business day in the range, the days with none
 * and the total difference (GET /v1/reports/till?from&to, REPORTS_VIEW, at most 366 days).
 * Read only: the till is typed on the daily close screen.
 */
export async function getTillReport(from: string, to: string): Promise<TillReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return TillReportSchema.parse(await request<unknown>('GET', `/v1/reports/till?${query}`));
}
