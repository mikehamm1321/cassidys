import { DeliveryReportSchema, type DeliveryReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 16 (w53): the delivery report (REPORTS_VIEW), at most 366 days. */
export async function getDeliveryReport(from: string, to: string): Promise<DeliveryReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return DeliveryReportSchema.parse(await request<unknown>('GET', `/v1/reports/delivery?${query}`));
}

/**
 * One table of a report as CSV text, as the hub names and formats it:
 * GET /v1/reports/<report>/<file>.csv?from&to (trend, operations, service, customers,
 * delivery).
 */
export async function getReportCsv(
  report: 'trend' | 'operations' | 'service' | 'customers' | 'delivery',
  file: string,
  from: string,
  to: string,
): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/${report}/${file}.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}
