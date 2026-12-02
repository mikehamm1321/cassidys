import { CustomersReportSchema, type CustomersReport } from '@cassidys/contracts';
import { request } from './menu-admin';

/** Wave 10: the customers report (REPORTS_VIEW and CUSTOMER_VIEW), business dates. */
export async function getCustomersReport(from: string, to: string): Promise<CustomersReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return CustomersReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/customers?${query}`),
  );
}
