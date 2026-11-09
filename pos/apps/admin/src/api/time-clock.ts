import {
  TimeShiftSchema,
  TimesheetSchema,
  type TimeShift,
  type TimeShiftAdd,
  type TimeShiftFix,
  type Timesheet,
} from '@cassidys/contracts';
import { request } from './menu-admin';

/** The time clock for managers (M9-T08c, TIME_MANAGE). */
export async function getTimesheet(from: string, to: string): Promise<Timesheet> {
  const query = new URLSearchParams({ from, to }).toString();
  return TimesheetSchema.parse(await request<unknown>('GET', `/v1/time-clock/timesheet?${query}`));
}

export async function fixShift(id: string, fix: TimeShiftFix): Promise<TimeShift> {
  return TimeShiftSchema.parse(
    await request<unknown>('PUT', `/v1/time-clock/shifts/${id}`, { body: JSON.stringify(fix) }),
  );
}

export async function addShift(add: TimeShiftAdd): Promise<TimeShift> {
  return TimeShiftSchema.parse(
    await request<unknown>('POST', '/v1/time-clock/shifts', { body: JSON.stringify(add) }),
  );
}

export async function getPayrollCsv(from: string, to: string): Promise<string> {
  const query = new URLSearchParams({ from, to }).toString();
  const body = await request<unknown>('GET', `/v1/time-clock/payroll.csv?${query}`, {
    headers: { accept: 'text/csv' },
  });
  if (typeof body !== 'string') throw new Error('The hub did not send a CSV file');
  return body;
}

/** The workweek (Sunday first) that holds a business date. */
export function weekStart(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

/** "2026-11-09T18:02:00Z" → "2026-11-09T10:02" for a datetime-local field (this PC's zone). */
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A datetime-local value (this PC's zone) as an instant. */
export function fromLocalInput(value: string): string {
  return new Date(value).toISOString();
}
