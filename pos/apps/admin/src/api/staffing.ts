import { StaffingWeekSchema, type StaffingWeek } from '@cassidys/contracts';
import { request } from './menu-admin';

/**
 * M9-T11 staffing suggestions for a workweek (TIME_MANAGE). Read only: there is no call
 * here, or anywhere in the panel, that adds, changes or publishes a shift.
 */
export async function getStaffingWeek(weekStart: string): Promise<StaffingWeek> {
  return StaffingWeekSchema.parse(
    await request<unknown>('GET', `/v1/shift-plan/weeks/${weekStart}/staffing`),
  );
}
