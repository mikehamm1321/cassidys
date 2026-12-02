import { reprintByText } from '@cassidys/printing';
import type { Transaction } from 'kysely';
import type { Database } from '../schema';

/**
 * The `BY: <name> <local time>` line of a reprint: the employee's display name as stored
 * (`staff` when there is none or it cannot be found: a reprint never fails over a name),
 * at `now` in the location's time zone.
 */
export async function reprintByLine(
  trx: Transaction<Database>,
  locationId: string,
  employeeId: string | null,
  now: Date,
): Promise<string> {
  const location = await trx
    .selectFrom('locations')
    .select('timezone')
    .where('id', '=', locationId)
    .executeTakeFirstOrThrow();
  const employee = employeeId
    ? await trx
        .selectFrom('employees')
        .select('display_name')
        .where('id', '=', employeeId)
        .where('location_id', '=', locationId)
        .executeTakeFirst()
    : undefined;
  return reprintByText(employee?.display_name ?? null, now, location.timezone);
}
