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
