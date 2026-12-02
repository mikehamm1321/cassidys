import { sql } from 'kysely';
import { businessDate, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * M10-T05e (BLUEPRINT §15.4 "DB restore then reconciliation"). A restored backup is some
 * minutes old: orders taken after it have numbers on printed tickets the database no
 * longer knows, and sign-ins, approvals and queued work are back as they were at the
 * backup. Run once, right after a restore and before the shop takes orders again:
 * - every order-number counter from the backup's business day on (and the continuous one,
 *   Q-15) moves forward, so no number already on a ticket is handed out again; today's
 *   counter is created if the backup had none (orders may have been taken since). The jump
 *   is the larger of `gap` (Q-47 default 100) and 5 numbers per minute the backup is old;
 * - every staff sign-in ends; unused manager approvals and pairing codes lapse (one used
 *   after the backup would otherwise be usable again);
 * - print jobs not yet sent at the backup may have printed since: they become UNKNOWN,
 *   which asks a manager to check the paper before any reprint (never a blind replay);
 * - scheduled orders whose timed send is due may have gone to the kitchen since: their send
 *   is held, and the terminals' "past its kitchen time and not sent" alert shows them;
 * - the restored hub lease (a dead process) is cleared; each location gets an audit entry.
 * What a backup cannot tell (revoked keys, devices or staff after the backup; card payments
 * since) is listed by the CLI for the manager, and is in the disaster-recovery runbook.
 * Running it twice moves the numbers twice: harmless, only bigger numbers.
 */
export const RESTORE_NUMBER_GAP_DEFAULT = 100;
/** Faster than Cassidy's busiest hour (150 orders/hour, §15.4) with room to spare. */
export const RESTORE_NUMBERS_PER_MINUTE = 5;
const CONTINUOUS_COUNTER = '0001-01-01';

export interface AfterRestoreOptions {
  now: Date;
  /** When the restored dump was started (its file name). */
  backupTakenAt: Date;
  idGen: IdGen;
  /** The least the numbers jump (Q-47 default 100). */
  gap?: number;
}

export interface AfterRestoreResult {
  /** How far the order numbers actually moved. */
  gap: number;
  locations: { locationId: string; businessDate: string }[];
  sessionsEnded: number;
  printJobsToCheck: number;
  scheduledSendsHeld: number;
}

export async function afterRestore(
  db: Db,
  options: AfterRestoreOptions,
): Promise<AfterRestoreResult> {
  const least = options.gap ?? RESTORE_NUMBER_GAP_DEFAULT;
  if (!Number.isInteger(least) || least < 1 || least > 100_000)
    throw new Error(`The number gap must be a whole number from 1 to 100000, got ${String(least)}`);
  const { now, backupTakenAt, idGen } = options;
  if (Number.isNaN(backupTakenAt.getTime()) || backupTakenAt.getTime() > now.getTime())
    throw new Error('The backup cannot be newer than now: check the backup time');
  const minutesLost = (now.getTime() - backupTakenAt.getTime()) / 60_000;
  const gap = Math.max(least, Math.ceil(minutesLost * RESTORE_NUMBERS_PER_MINUTE));

  return db.transaction().execute(async (trx) => {
    const locations = await trx
      .selectFrom('locations')
      .select(['id', 'timezone', 'business_day_cutoff'])
      .execute();
    const result: AfterRestoreResult = {
      gap,
      locations: [],
      sessionsEnded: 0,
      printJobsToCheck: 0,
      scheduledSendsHeld: 0,
    };
    for (const location of locations) {
      const cutoff = location.business_day_cutoff.slice(0, 5);
      const today = businessDate(now, location.timezone, cutoff);
      const fromDay = businessDate(backupTakenAt, location.timezone, cutoff);
      await trx
        .insertInto('order_counters')
        .values({ location_id: location.id, business_date: today, last_number: 0 })
        .onConflict((oc) => oc.columns(['location_id', 'business_date']).doNothing())
        .execute();
      await trx
        .updateTable('order_counters')
        .set({ last_number: sql<number>`last_number + ${gap}` })
        .where('location_id', '=', location.id)
        .where((eb) =>
          eb.or([eb('business_date', '>=', fromDay), eb('business_date', '=', CONTINUOUS_COUNTER)]),
        )
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: idGen.next(),
          location_id: location.id,
          actor_employee_id: null,
          device_id: null,
          action: 'DATABASE_RESTORED',
          target_type: null,
          target_id: null,
          reason: null,
          details: JSON.stringify({
            backupTakenAt: backupTakenAt.toISOString(),
            restoredAt: now.toISOString(),
            numberGap: gap,
            fromBusinessDate: fromDay,
          }),
          request_id: null,
        })
        .execute();
      result.locations.push({ locationId: location.id, businessDate: today });
    }
    const ended = await trx
      .updateTable('staff_sessions')
      .set({ revoked_at: now, revoke_reason: 'DATABASE_RESTORED' })
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    result.sessionsEnded = Number(ended.numUpdatedRows);
    await trx
      .updateTable('manager_overrides')
      .set({ expires_at: now })
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .execute();
    await trx
      .updateTable('device_pairing_codes')
      .set({ expires_at: now })
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .execute();
    const unsent = await trx
      .updateTable('print_jobs')
      .set({
        status: 'UNKNOWN',
        locked_by: null,
        locked_at: null,
        last_error: 'DATABASE_RESTORED: may have printed after the backup; check before reprinting',
      })
      .where('status', 'in', ['QUEUED', 'SENDING'])
      .executeTakeFirst();
    result.printJobsToCheck = Number(unsent.numUpdatedRows);
    const held = await trx
      .updateTable('outbox_events')
      .set({
        dead_at: now,
        last_error: 'DATABASE_RESTORED: may have gone to the kitchen after the backup',
      })
      .where('event_type', '=', 'order.fire_due')
      .where('published_at', 'is', null)
      .where('dead_at', 'is', null)
      .where('available_at', '<=', now)
      .executeTakeFirst();
    result.scheduledSendsHeld = Number(held.numUpdatedRows);
    await trx.deleteFrom('hub_leases').execute();
    return result;
  });
}
