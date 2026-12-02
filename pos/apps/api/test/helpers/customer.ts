import type { CustomerSelection } from '@cassidys/contracts';
import { CustomerStore, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import type { StaffFixture } from './staff';

/**
 * Q-67: the hub sends a staff pickup or dine-in order only with a customer the shop can
 * call. Tests that are about something else attach this synthetic customer when they create
 * the order (`customer` on POST /v1/orders) instead of loosening the rule.
 */
export async function seedCustomer(
  db: Db,
  locationId: string,
  staff: Pick<StaffFixture, 'deviceId' | 'owner'>,
  details: { name?: string; phones?: string[] } = {},
): Promise<NonNullable<CustomerSelection>> {
  const store = new CustomerStore(db, systemClock, systemIdGen);
  const id = systemIdGen.next();
  const phones = details.phones ?? ['+15595550142'];
  await store.save({
    id,
    locationId,
    expectedVersion: 0,
    key: `seed-customer-${id}`,
    actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
    details: {
      name: details.name ?? 'Test customer',
      notes: '',
      flags: [],
      // Several numbers, none primary, is a real file: the order then picks none of them.
      phones: phones.map((number, index) => ({
        id: systemIdGen.next(),
        label: '',
        number,
        primary: phones.length === 1 && index === 0,
      })),
      addresses: [],
    },
  });
  const saved = await store.get(locationId, id);
  if (!saved) throw new Error('seedCustomer: the synthetic customer was not saved');
  return { customerId: saved.id, customerVersion: saved.version };
}

const defaults = new WeakMap<Db, Map<string, Promise<NonNullable<CustomerSelection>>>>();

/**
 * One synthetic customer with a phone per database and location, made on first use: the
 * default `customer` for test orders that are not about customers.
 */
export function defaultCustomer(
  db: Db,
  locationId: string,
  staff: Pick<StaffFixture, 'deviceId' | 'owner'>,
): Promise<NonNullable<CustomerSelection>> {
  let byLocation = defaults.get(db);
  if (byLocation === undefined) {
    byLocation = new Map();
    defaults.set(db, byLocation);
  }
  let made = byLocation.get(locationId);
  if (made === undefined) {
    made = seedCustomer(db, locationId, staff);
    byLocation.set(locationId, made);
  }
  return made;
}
