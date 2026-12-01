import {
  HourlyReportSchema,
  type HourlyReport,
  type HourlyReportSection,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/**
 * RPT-S3 (owner, 2026-12-01): hour by hour, as SelbySoft's "Time Period" report
 * (GET /v1/reports/hourly?from&to, REPORTS_VIEW, at most 366 days).
 */
export async function getHourlyReport(from: string, to: string): Promise<HourlyReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return HourlyReportSchema.parse(await request<unknown>('GET', `/v1/reports/hourly?${query}`));
}

/** One table of the hourly report as CSV text (`groups` or `tickets`), as the hub builds it. */
export async function getHourlyCsv(
  section: HourlyReportSection,
  from: string,
  to: string,
): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/hourly/${section}.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}
