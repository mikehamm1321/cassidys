import {
  LaborHourlyReportSchema,
  LaborOvertimeReportSchema,
  LaborScheduleReportSchema,
  TimeEditsReportSchema,
  type LaborHourlyReport,
  type LaborOvertimeReport,
  type LaborScheduleReport,
  type TimeEditsReport,
} from '@cassidys/contracts';
import { request } from './menu-admin';

const query = (params: Record<string, string>) => new URLSearchParams(params).toString();

/** Labor against sales by hour or quarter-hour (the owner's, PAY_RATES_MANAGE). */
export async function getLaborHourly(
  from: string,
  to: string,
  step: '60' | '15',
): Promise<LaborHourlyReport> {
  return LaborHourlyReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/labor/hourly?${query({ from, to, step })}`),
  );
}

/** Planned against clocked time by day and person (managers, TIME_MANAGE). */
export async function getLaborSchedule(from: string, to: string): Promise<LaborScheduleReport> {
  return LaborScheduleReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/labor/schedule?${query({ from, to })}`),
  );
}

/** The workweek holding `week`: hours so far and projected (managers, TIME_MANAGE). */
export async function getLaborOvertime(week: string): Promise<LaborOvertimeReport> {
  return LaborOvertimeReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/labor/overtime?${query({ week })}`),
  );
}

/** Every time-punch edit saved in the dates (managers, TIME_MANAGE). */
export async function getTimeEdits(from: string, to: string): Promise<TimeEditsReport> {
  return TimeEditsReportSchema.parse(
    await request<unknown>('GET', `/v1/reports/time-edits?${query({ from, to })}`),
  );
}

/** One hub-built CSV table: `path` is e.g. `/v1/reports/labor/hourly/slots.csv`. */
export async function getHubCsv(path: string, params: Record<string, string>): Promise<string> {
  const body = await request<unknown>('GET', `${path}?${query(params)}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}
