import { OperationsReportSchema, type OperationsReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** The hub's operations report (wave 10, REPORTS_VIEW) for business dates `from`–`to`. */
export async function getOperationsReport(from: string, to: string): Promise<OperationsReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return OperationsReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/operations?${query}`),
  );
}
