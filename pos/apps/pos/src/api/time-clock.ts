import {
  TimeClockStateSchema,
  type TimeClockState,
  type TimePunchAction,
} from '@cassidys/contracts';
import { ApiError, idempotencyKey, request } from './request';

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

/**
 * One key per tap. When the reply is lost (the hub may have saved the punch), the call is
 * sent once more with the same key, so the hub answers with the saved punch instead of
 * "already clocked in".
 */
export async function timeClockPunch(
  pin: string,
  action: TimePunchAction,
  employeeId?: string,
): Promise<TimeClockState> {
  const key = idempotencyKey();
  const send = () =>
    request<unknown>('POST', '/v1/time-clock/punch', {
      body: employeeId === undefined ? { pin, action } : { pin, employeeId, action },
      headers: { 'idempotency-key': key },
    });
  let answer: unknown;
  try {
    answer = await send();
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 0)) throw error;
    answer = await send();
  }
  return TimeClockStateSchema.parse(answer);
}
