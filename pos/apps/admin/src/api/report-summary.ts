import {
  SummaryReportSchema,
  type SummaryReport,
  type SummaryReportSection,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 16: the business summary (REPORTS_VIEW), at most 366 days. */
export async function getSummaryReport(from: string, to: string): Promise<SummaryReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return SummaryReportSchema.parse(await request<unknown>('GET', `/v1/reports/summary?${query}`));
}

/** One table of the summary as CSV text, as the hub names and formats it. */
export async function getSummaryCsv(
  section: SummaryReportSection,
  from: string,
  to: string,
): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/summary/${section}.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}
