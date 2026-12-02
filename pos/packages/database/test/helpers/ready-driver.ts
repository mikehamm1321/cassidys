import type { Clock, IdGen } from '@cassidys/domain';
import { systemIdGen } from '@cassidys/domain';
import type { Db } from '../../src/db';
import { CashStore } from '../../src/accounting/cash';
import { TimeClockStore } from '../../src/staff/time-clock';

/**
 * Q-82 (2026-11-22): a driver leaves on a run only when clocked in and given a cash bank.
 * Test setup for "a driver ready to go": clock the driver in (unless already) and issue the
 * shift's bank from a drawer made for it. Both go through the real stores. The bank is $0
 * unless asked: it moves no money, so a test's cash stays as it was.
 */
export async function clockInDriver(
  db: Db,
  input: { locationId: string; employeeId: string; clock: Clock; ids?: IdGen },
): Promise<void> {
  const time = new TimeClockStore(db);
  if (await time.openShift(input.locationId, input.employeeId)) return;
  const ids = input.ids ?? systemIdGen;
  await time.punch({
    locationId: input.locationId,
    employeeId: input.employeeId,
    deviceId: null,
    action: 'CLOCK_IN',
    now: input.clock.now(),
    newId: () => ids.next(),
  });
}

/** Issue a bank for the shift; returns the drawer it came from and the cash state version. */
export async function issueDriverBank(
  db: Db,
  input: {
    locationId: string;
    shiftId: string;
    clock: Clock;
    ids?: IdGen;
    bankCents?: number;
    drawerId?: string;
    actor?: { deviceId: string; employeeId: string };
  },
): Promise<{ drawerId: string; version: number }> {
  const ids = input.ids ?? systemIdGen;
  const cash = new CashStore(db, input.clock, ids);
  const context = () => ({
    actor: input.actor ?? { deviceId: ids.next(), employeeId: ids.next() },
    key: ids.next(),
    canManage: true,
  });
  const bankCents = input.bankCents ?? 0;
  let drawerId = input.drawerId;
  if (!drawerId) {
    drawerId = ids.next();
    await cash.execute(
      input.locationId,
      {
        type: 'CREATE_DRAWER',
        drawerId,
        name: `Driver banks ${drawerId}`,
        openingCents: bankCents,
      },
      context(),
    );
  }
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

/** Clock in and issue the bank: everything a driver needs before DEPART or START. */
export async function readyDriver(
  db: Db,
  input: {
    locationId: string;
    shiftId: string;
    employeeId: string;
    clock: Clock;
    ids?: IdGen;
    bankCents?: number;
    drawerId?: string;
  },
): Promise<{ drawerId: string; version: number }> {
  await clockInDriver(db, input);
  return issueDriverBank(db, input);
}

/**
 * A driver shift with a bank closes only after settlement: hand the bank back into its drawer
 * and settle at a balance of zero. For tests whose own cash is otherwise nothing.
 */
export async function settleDriverBank(
  db: Db,
  input: {
    locationId: string;
    shiftId: string;
    clock: Clock;
    drawerId: string;
    ids?: IdGen;
    bankCents?: number;
  },
): Promise<void> {
  const ids = input.ids ?? systemIdGen;
  const cash = new CashStore(db, input.clock, ids);
  const context = () => ({
    actor: { deviceId: ids.next(), employeeId: ids.next() },
    key: ids.next(),
    canManage: true,
  });
  const version = async () =>
    (
      await db
        .selectFrom('driver_cash_states')
        .select('version')
        .where('shift_id', '=', input.shiftId)
        .executeTakeFirst()
    )?.version ?? 0;
  const bankCents = input.bankCents ?? 0;
  // A $0 bank has nothing to hand back.
  if (bankCents > 0)
    await cash.execute(
      input.locationId,
      {
        type: 'HAND_IN',
        shiftId: input.shiftId,
        expectedVersion: await version(),
        drawerId: input.drawerId,
        amountCents: input.bankCents ?? 0,
        reason: 'Test bank handed back',
      },
      context(),
    );
  await cash.execute(
    input.locationId,
    {
      type: 'SETTLE',
      shiftId: input.shiftId,
      expectedVersion: await version(),
      expectedBalanceCents: 0,
      receiptsReceived: true,
      allCashReceived: true,
    },
    context(),
  );
}
