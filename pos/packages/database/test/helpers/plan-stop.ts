import { systemIdGen, type Clock } from '@cassidys/domain';
import type { Db } from '../../src/db';
import { DriverShiftStore } from '../../src/delivery/driver-shifts';

/**
 * Q-83: put a delivery on a new driver's plan, as the planner would (the order row is not
 * locked: a test fixture, written before the payment it is about). Returns the shift.
 */
export async function planFor(
  db: Db,
  clock: Clock,
  locationId: string,
  orderId: string,
  actor: { employeeId: string; deviceId: string },
): Promise<string> {
  const driver = systemIdGen.next(),
    shiftId = systemIdGen.next();
  await db
    .insertInto('employees')
    .values({
      id: driver,
      location_id: locationId,
      display_name: 'Synthetic driver',
      role_id: 'DRIVER',
      active: true,
      pin_hash: 'test',
      failed_pin_attempts: 0,
      locked_until: null,
      created_at: clock.now(),
      updated_at: clock.now(),
    })
    .execute();
  await new DriverShiftStore(db, clock, systemIdGen).execute(
    locationId,
    { type: 'OPEN', shiftId, employeeId: driver, bankCents: 0 },
    { actor, key: systemIdGen.next(), canManage: true },
  );
  await db
    .insertInto('delivery_plans')
    .values({
      location_id: locationId,
      shift_id: shiftId,
      employee_id: driver,
      version: 1,
      updated_at: clock.now(),
    })
    .execute();
  await db
    .insertInto('delivery_plan_stops')
    .values({ location_id: locationId, shift_id: shiftId, order_id: orderId, position: 1 })
    .execute();
  return shiftId;
}

/**
 * Puts the order on a run that is out: its driver has left with it (Q-88: only then is its
 * cash the driver's). Written by hand, as `planFor` is, for tests of the payment rules.
 */
export async function departFor(
  db: Db,
  clock: Clock,
  locationId: string,
  orderId: string,
  actor: { employeeId: string; deviceId: string },
): Promise<string> {
  const shiftId = await planFor(db, clock, locationId, orderId, actor);
  const plan = await db
    .selectFrom('delivery_plans')
    .select('employee_id')
    .where('shift_id', '=', shiftId)
    .executeTakeFirstOrThrow();
  await db.deleteFrom('delivery_plan_stops').where('order_id', '=', orderId).execute();
  const runId = systemIdGen.next();
  await db
    .insertInto('delivery_runs')
    .values({
      id: runId,
      location_id: locationId,
      shift_id: shiftId,
      employee_id: plan.employee_id,
      version: 1,
      status: 'DEPARTED',
      departed_at: clock.now(),
      returned_at: null,
    })
    .execute();
  await db
    .insertInto('delivery_run_stops')
    .values({
      location_id: locationId,
      run_id: runId,
      order_id: orderId,
      position: 1,
      delivered_at: null,
      active: true,
    })
    .execute();
  return shiftId;
}
