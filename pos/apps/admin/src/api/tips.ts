import { TipsReportSchema, type TipsReport } from '@cassidys/contracts';
import { csvDollars, toCsv, type CsvCell } from '@cassidys/domain';
import { request } from './menu-admin';

/** M6-T12d: the tips the hub recorded per employee on one business day (REPORTS_VIEW). */
export async function getTips(date: string): Promise<TipsReport> {
  const query = new URLSearchParams({ date }).toString();
  return TipsReportSchema.parse(await request<unknown>('GET', `/v1/reports/tips?${query}`));
}

/** The download's file name: one file per business day. */
export const tipsCsvName = (r: TipsReport) => `tips-${r.businessDate}.csv`;

/**
 * The tips report as CSV text, built in the browser from the same numbers the table shows
 * (no second route, no second calculation): one row per employee, the total, and card
 * tips not yet given to a driver when there are any. Dollars from integer cents.
 */
export function tipsCsv(r: TipsReport): string {
  const rows: CsvCell[][] = [
    [
      'Business date',
      'Employee',
      'Cash tips declared',
      'Card tips',
      'Total tips',
      'Card tips paid out',
      'Card tips still owed',
    ],
  ];
  const line = (name: string, f: TipsReport['totals']): CsvCell[] => [
    r.businessDate,
    name,
    csvDollars(f.cashTipsDeclaredCents),
    csvDollars(f.cardTipsCents),
    csvDollars(f.tipsCents),
    csvDollars(f.cardTipsPaidCents),
    csvDollars(f.cardTipsOwedCents),
  ];
  for (const e of r.employees) rows.push(line(e.displayName, e));
  rows.push(line('Total', r.totals));
  if (r.unassignedCardTipsCents !== 0)
    rows.push([
      r.businessDate,
      'Not yet given to a driver',
      '',
      csvDollars(r.unassignedCardTipsCents),
      csvDollars(r.unassignedCardTipsCents),
      '',
      '',
    ]);
  return toCsv(rows);
}
