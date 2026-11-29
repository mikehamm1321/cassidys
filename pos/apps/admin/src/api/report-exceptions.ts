import { ExceptionsReportSchema, type ExceptionsReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** The exceptions report (REPORTS_VIEW): events to review, for business dates `from`–`to`. */
export async function getExceptionsReport(from: string, to: string): Promise<ExceptionsReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return ExceptionsReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/exceptions?${query}`),
  );
}
