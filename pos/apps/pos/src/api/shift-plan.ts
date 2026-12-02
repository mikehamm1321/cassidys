import { MyPlannedShiftsSchema, type MyPlannedShifts } from '@cassidys/contracts';
import { request } from './request';

/**
 * The signed-in person's own published shifts from today on (M9-T09a). Read-only: the
 * terminal never changes a shift, and the hub answers only for the person signed in.
 */
export async function getMyShifts(signal?: AbortSignal): Promise<MyPlannedShifts> {
  return MyPlannedShiftsSchema.parse(
    await request<unknown>('GET', '/v1/shift-plan/mine', signal ? { signal } : {}),
  );
}
