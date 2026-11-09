import {
  TimeClockStateSchema,
  type TimeClockState,
  type TimePunchAction,
} from '@cassidys/contracts';
import { request } from './request';

/**
 * The time clock on this terminal (M9-T08b). The PIN identifies the employee with
 * sign-in's lockouts; no POS session is started and no staff token is stored.
 */
export async function timeClockStatus(pin: string, employeeId?: string): Promise<TimeClockState> {
  return TimeClockStateSchema.parse(
    await request<unknown>('POST', '/v1/time-clock/status', {
      body: employeeId === undefined ? { pin } : { pin, employeeId },
    }),
  );
}

export async function timeClockPunch(
  pin: string,
  action: TimePunchAction,
  employeeId?: string,
): Promise<TimeClockState> {
  return TimeClockStateSchema.parse(
    await request<unknown>('POST', '/v1/time-clock/punch', {
      body: employeeId === undefined ? { pin, action } : { pin, employeeId, action },
    }),
  );
}
