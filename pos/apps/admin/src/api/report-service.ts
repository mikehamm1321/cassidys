import { ServiceReportSchema, type ServiceReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 10: kitchen, delivery and driver times for business dates (REPORTS_VIEW). */
export async function getServiceReport(from: string, to: string): Promise<ServiceReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return ServiceReportSchema.parse(await request<unknown>('GET', `/v1/reports/service?${query}`));
}
