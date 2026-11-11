import { TrendReportSchema, type TrendReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 10: the trend report (REPORTS_VIEW), at most 366 days. */
export async function getTrendReport(from: string, to: string): Promise<TrendReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return TrendReportSchema.parse(await request<unknown>('GET', `/v1/reports/trend?${query}`));
}
