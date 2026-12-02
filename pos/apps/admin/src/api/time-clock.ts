import {
  TimeShiftSchema,
  TimesheetSchema,
  type TimeShift,
  type TimeShiftAdd,
  type TimeShiftFix,
  type Timesheet,
} from '@cassidys/contracts';
import { request } from './menu-admin';
import {
  getShopTime,
  setShopTime,
  shopWallTimeOf,
  shopWallTimeToInstant,
} from '../model/shop-time';

/** The time clock for managers (M9-T08c, TIME_MANAGE). */
export async function getTimesheet(from: string, to: string): Promise<Timesheet> {
  const query = new URLSearchParams({ from, to }).toString();
  const sheet = TimesheetSchema.parse(
    await request<unknown>('GET', `/v1/time-clock/timesheet?${query}`),
  );
  // The hub says which zone its times are in; punch edits are typed in that zone.
  setShopTime({ timeZone: sheet.timeZone });
  return sheet;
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

/**
 * "2026-11-09T18:02:00Z" → "2026-11-09T10:02" for a datetime-local field, on the shop's
 * clock (not this PC's), so a punch is read and typed in the shop's time.
 */
export function toLocalInput(iso: string, timeZone: string = getShopTime().timeZone): string {
  return shopWallTimeOf(iso, timeZone);
}

/**
 * A datetime-local value typed on the shop's clock as an instant. On the night the clocks go
 * back, a time that happens twice is the first one; on the night they go forward, a time
 * that never happened (2:30) is read as the same distance past the jump (3:30).
 */
export function fromLocalInput(value: string, timeZone: string = getShopTime().timeZone): string {
  const instant = shopWallTimeToInstant(value, timeZone);
  // As before, text that is not a date and time is an error, not a guess.
  if (instant === undefined) throw new RangeError(`Not a date and time: "${value}"`);
  return instant;
}
