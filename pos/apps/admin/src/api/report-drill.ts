import {
  ReportDrillSchema,
  SummaryReportSchema,
  TrendReportSchema,
  type ReportCompareMode,
  type ReportDrill,
  type ReportDrillFilters,
  type SummaryReport,
  type TrendReport,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/**
 * RPT-R56 (G7): the orders behind a report figure (REPORTS_VIEW): the newest 200 with how
 * many there are and their totals, from GET /v1/reports/orders?from&to&<filters>.
 */
export async function getReportOrders(
  from: string,
  to: string,
  filters: ReportDrillFilters,
): Promise<ReportDrill> {
  const query = new URLSearchParams({ from, to });
  for (const [name, value] of Object.entries(filters))
    if (value !== undefined) query.set(name, String(value));
  return ReportDrillSchema.parse(
    await request<unknown>('GET', `/v1/reports/orders?${query.toString()}`),
  );
}

/** `?from&to`, with `&compare=` only when it is not the days just before (the hub's default). */
function comparedQuery(from: string, to: string, compare: ReportCompareMode): string {
  const query = new URLSearchParams({ from, to });
  if (compare !== 'previous') query.set('compare', compare);
  return query.toString();
}

/** RPT-R56 (G8): the business summary compared as chosen (GET /v1/reports/summary). */
export async function getComparedSummary(
  from: string,
  to: string,
  compare: ReportCompareMode,
): Promise<SummaryReport> {
  return SummaryReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/summary?${comparedQuery(from, to, compare)}`),
  );
}

/** RPT-R56 (G8): the trend report compared as chosen (GET /v1/reports/trend). */
export async function getComparedTrend(
  from: string,
  to: string,
  compare: ReportCompareMode,
): Promise<TrendReport> {
  return TrendReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/trend?${comparedQuery(from, to, compare)}`),
  );
}
