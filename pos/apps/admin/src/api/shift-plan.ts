import {
  AvailabilitySavedSchema,
  PlannedShiftSchema,
  ShiftPlanConflictDetailsSchema,
  ShiftPlanWeekSchema,
  type PlannedShift,
  type PlannedShiftChange,
  type PlannedShiftCreate,
  type ShiftPlanConflict,
  type ShiftPlanWeek,
  type UnavailableTimeEntry,
  type UnavailableTimeInput,
} from '@cassidys/contracts';
import { ApiError, request } from './menu-admin';

/** Advance shift planning for managers (M9-T09a, TIME_MANAGE). */
export async function getPlanWeek(date: string): Promise<ShiftPlanWeek> {
  return ShiftPlanWeekSchema.parse(await request<unknown>('GET', `/v1/shift-plan/weeks/${date}`));
}

/** `key` is made once per Save press, so a retry of the same press never adds a second shift. */
export async function addPlannedShift(
  shift: PlannedShiftCreate,
  key: string,
): Promise<PlannedShift> {
  return PlannedShiftSchema.parse(
    await request<unknown>('POST', '/v1/shift-plan/shifts', {
      body: JSON.stringify(shift),
      headers: { 'idempotency-key': key },
    }),
  );
}

export async function changePlannedShift(
  id: string,
  change: PlannedShiftChange,
): Promise<PlannedShift> {
  return PlannedShiftSchema.parse(
    await request<unknown>('PUT', `/v1/shift-plan/shifts/${id}`, { body: JSON.stringify(change) }),
  );
}

export async function deletePlannedShift(id: string, expectedRevision: number): Promise<void> {
  const query = new URLSearchParams({ expectedRevision: String(expectedRevision) }).toString();
  await request<unknown>('DELETE', `/v1/shift-plan/shifts/${id}?${query}`);
}

export async function setUnavailable(
  employeeId: string,
  unavailable: UnavailableTimeInput[],
): Promise<UnavailableTimeEntry[]> {
  const body = await request<unknown>('PUT', `/v1/shift-plan/availability/${employeeId}`, {
    body: JSON.stringify({ unavailable }),
  });
  return AvailabilitySavedSchema.parse(body).unavailable;
}

export type PublishResult =
  { kind: 'published'; week: ShiftPlanWeek } | { kind: 'warnings'; conflicts: ShiftPlanConflict[] };

/**
 * Publishes the week. If the hub finds warnings it refuses and lists them; the manager then
 * confirms and the same key goes again with the acknowledgement (the refusal changed nothing).
 */
export async function publishPlanWeek(
  weekStart: string,
  acknowledgeConflicts: boolean,
  key: string,
): Promise<PublishResult> {
  try {
    const body = await request<unknown>('POST', `/v1/shift-plan/weeks/${weekStart}/publish`, {
      body: JSON.stringify(acknowledgeConflicts ? { acknowledgeConflicts: true } : {}),
      headers: { 'idempotency-key': key },
    });
    return { kind: 'published', week: ShiftPlanWeekSchema.parse(body) };
  } catch (cause) {
    if (cause instanceof ApiError && cause.code === 'SHIFT_PLAN_CONFLICTS') {
      const details = ShiftPlanConflictDetailsSchema.safeParse(cause.details);
      return { kind: 'warnings', conflicts: details.success ? details.data.conflicts : [] };
    }
    throw cause;
  }
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Mon 11/16" for a column head. */
export function dayHead(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()] ?? ''} ${String(d.getUTCMonth() + 1)}/${String(d.getUTCDate())}`;
}

/** "17:30" → "5:30 PM". */
export function clockLabel(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}${m === 0 ? '' : `:${String(m).padStart(2, '0')}`} ${h < 12 ? 'AM' : 'PM'}`;
}
