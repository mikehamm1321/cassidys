import { SalesReportSchema, type SalesReport, type SalesReportSection } from '@cassidys/contracts';
import { request } from './menu-admin';

/** The hub's sales report (M9-T07, REPORTS_VIEW) for business dates `from`–`to`. */
export async function getSalesReport(from: string, to: string): Promise<SalesReport> {
  const query = new URLSearchParams({ from, to }).toString();
  return SalesReportSchema.parse(await request<unknown>('GET', `/v1/reports/sales?${query}`));
}

/** One section as CSV text, as the hub names and formats it. */
export async function getSalesCsv(
  section: SalesReportSection,
  from: string,
  to: string,
): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/sales/${section}.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** M9-T06: the ProfitPlus sales file (docs/specifications/PROFITPLUS_EXPORT.md). */
export async function getProfitPlusCsv(from: string, to: string): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/profitplus.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** M9-T10: the daily sales journal for the bookkeeper (QuickBooks Online layout). */
export async function getJournalCsv(from: string, to: string): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/reports/journal.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** Hands the CSV to the browser as a download (the hub needs the staff headers, so no plain link). */
export function saveCsv(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Today's business date on this computer: the shop's day runs to 4 AM, so 1 AM on
 * Saturday is still Friday. (The back-office PC is in the shop's time zone.)
 */
export function businessDate(now: Date, cutoffHour = 4): string {
  const shifted = new Date(now.getTime() - cutoffHour * 3_600_000);
  return localDate(shifted);
}

/** YYYY-MM-DD in this computer's time zone. */
export function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A business date `days` earlier or later (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
