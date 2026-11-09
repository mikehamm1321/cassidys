import {
  LaborReportSchema,
  PayRateSchema,
  PayRatesSchema,
  type LaborReport,
  type PayRate,
  type PayRateAdd,
  type PayRates,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** M9-T09: pay rates (the owner, PAY_RATES_MANAGE). */
export async function getPayRates(): Promise<PayRates> {
  return PayRatesSchema.parse(await request<unknown>('GET', '/v1/staff/pay-rates'));
}

export async function addPayRate(employeeId: string, add: PayRateAdd): Promise<PayRate> {
  return PayRateSchema.parse(
    await request<unknown>('POST', `/v1/staff/${employeeId}/pay-rates`, {
      body: JSON.stringify(add),
    }),
  );
}

/** M9-T09: labor % by business day (REPORTS_VIEW), at most 62 days. */
export async function getLaborReport(from: string, to: string): Promise<LaborReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return LaborReportSchema.parse(await request<unknown>('GET', `/v1/reports/labor?${query}`));
}

/** "18.50" → 1850 cents, or undefined when it is not a plain amount of dollars and cents. */
export function centsFromDollars(text: string): number | undefined {
  const m = /^\s*\$?\s*(\d{1,4})(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (m === null) return undefined;
  const dollars = Number(m[1]);
  const cents = Number((m[2] ?? '0').padEnd(2, '0'));
  return dollars * 100 + cents;
}
