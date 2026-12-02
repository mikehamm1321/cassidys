import { CashStore, TimeClockStore, type Db } from '@cassidys/database';
import { systemIdGen, type Clock } from '@cassidys/domain';

/**
 * Q-82 (owner, 2026-11-22): a driver leaves on a run only when clocked in and given a cash
 * bank. Test setup through the real stores: clock the driver in (unless already) and, unless
 * `bankCents` is null, issue the shift's bank from a drawer made for it.
 */
export async function readyDriver(
  db: Db,
  input: {
    locationId: string;
    shiftId: string;
    employeeId: string;
    clock: Clock;
    bankCents?: number | null;
  },
): Promise<{ drawerId: string | null; version: number }> {
  const ids = systemIdGen;
  const time = new TimeClockStore(db);
  if (!(await time.openShift(input.locationId, input.employeeId)))
    await time.punch({
      locationId: input.locationId,
      employeeId: input.employeeId,
      deviceId: null,
      action: 'CLOCK_IN',
      now: input.clock.now(),
      newId: () => ids.next(),
    });
  if (input.bankCents === null) return { drawerId: null, version: 0 };
  const bankCents = input.bankCents ?? 0;
  const cash = new CashStore(db, input.clock, ids);
  const context = () => ({
    actor: { deviceId: ids.next(), employeeId: ids.next() },
    key: ids.next(),
    canManage: true,
  });
  const drawerId = ids.next();
  await cash.execute(
    input.locationId,
    { type: 'CREATE_DRAWER', drawerId, name: `Driver banks ${drawerId}`, openingCents: bankCents },
    context(),
  );
  const state = await db
    .selectFrom('driver_cash_states')
    .select('version')
    .where('shift_id', '=', input.shiftId)
    .executeTakeFirst();
  const saved = await cash.execute(
    input.locationId,
    {
      type: 'ISSUE_BANK',
      shiftId: input.shiftId,
      expectedVersion: state?.version ?? 0,
      drawerId,
      amountCents: bankCents,
      reason: 'Test starting bank',
    },
    context(),
  );
  return { drawerId, version: saved.version ?? (state?.version ?? 0) + 1 };
}
