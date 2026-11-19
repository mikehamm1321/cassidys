import type { CheckResult, Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import { PrinterHealthStore } from '../production/health';

/**
 * M10-T07: the monitor's checks that read the hub database. Each returns one result a phone
 * can show; the alert rules (domain `evaluateAlerts`) decide when to tell the owner.
 */
export interface DatabaseCheckOptions {
  /** A live hub refuses to send food with no kitchen station on (R-01). */
  requireKitchenStation?: boolean;
  scheduleLeadMinutes?: number;
}

/** Realtime and kitchen updates waiting this long mean screens are behind. */
export const OUTBOX_WARN_MS = 2 * 60_000;
export const OUTBOX_CRITICAL_MS = 10 * 60_000;
/** Updates that failed for good in this window are reported. */
export const DEAD_LETTER_WINDOW_MS = 24 * 60 * 60_000;

export async function outboxCheck(db: Db, clock: Clock): Promise<CheckResult> {
  const now = clock.now();
  const waiting = await db
    .selectFrom('outbox_events')
    .select((eb) => [
      eb.fn.countAll<string>().as('n'),
      eb.fn.min<Date | null>('available_at').as('oldest'),
    ])
    .where('published_at', 'is', null)
    .where('dead_at', 'is', null)
    .where('available_at', '<=', now)
    .executeTakeFirstOrThrow();
  const failed = await db
    .selectFrom('outbox_events')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('dead_at', '>', new Date(now.getTime() - DEAD_LETTER_WINDOW_MS))
    .executeTakeFirstOrThrow();
  const n = Number(waiting.n);
  const ageMs = waiting.oldest === null ? 0 : now.getTime() - new Date(waiting.oldest).getTime();
  const minutes = Math.floor(ageMs / 60_000);
  if (ageMs >= OUTBOX_WARN_MS)
    return {
      id: 'outbox',
      severity: ageMs >= OUTBOX_CRITICAL_MS ? 'critical' : 'warning',
      summary: `${String(n)} update${n === 1 ? '' : 's'} for terminals, kitchen screens or timed sends waiting ${String(minutes)} minutes: screens may be behind. Restart the hub if it does not clear.`,
    };
  const dead = Number(failed.n);
  if (dead > 0)
    return {
      id: 'outbox',
      severity: 'warning',
      summary: `${String(dead)} update${dead === 1 ? '' : 's'} failed for good in the last day: check the hub log.`,
    };
  return { id: 'outbox', severity: 'ok', summary: 'Updates are flowing' };
}

/** Wrong PINs or terminal lockouts in the last hour that look like guessing (M10-T01). */
export const PIN_GUESS_LIMITS = { wrongPins: 15, lockouts: 3 };

/**
 * M10-T01: slow PIN guessing can stay under each terminal's lockout, so the owner is told
 * when wrong PINs or lockouts pile up across the shop (normal days have a few typos).
 */
export async function pinGuessCheck(db: Db, clock: Clock): Promise<CheckResult> {
  const since = new Date(clock.now().getTime() - 60 * 60_000);
  const rows = await db
    .selectFrom('audit_logs')
    .select(['action', (eb) => eb.fn.countAll<string>().as('n')])
    .where('action', 'in', ['PIN_REJECTED', 'DEVICE_LOCKED'])
    .where('occurred_at', '>', since)
    .groupBy('action')
    .execute();
  const count = (action: string) => Number(rows.find((r) => r.action === action)?.n ?? 0);
  const wrong = count('PIN_REJECTED'),
    locks = count('DEVICE_LOCKED');
  if (wrong >= PIN_GUESS_LIMITS.wrongPins || locks >= PIN_GUESS_LIMITS.lockouts)
    return {
      id: 'pins',
      severity: 'warning',
      summary: `${String(wrong)} wrong PINs and ${String(locks)} terminal lockouts in the last hour: someone may be guessing PINs. Check the audit log, and change PINs if needed.`,
    };
  return { id: 'pins', severity: 'ok', summary: 'No sign of PIN guessing' };
}

/** The same alert every terminal shows (printers, kitchen stations, orders not sent). */
export async function kitchenChecks(
  db: Db,
  clock: Clock,
  idGen: IdGen,
  options: DatabaseCheckOptions = {},
): Promise<CheckResult[]> {
  const locations = await db.selectFrom('locations').select(['id', 'name']).execute();
  const health = new PrinterHealthStore(db, clock, idGen);
  const results: CheckResult[] = [];
  for (const location of locations) {
    const summary = await health.summary(location.id, options);
    const prefix = locations.length > 1 ? `${location.name}: ` : '';
    results.push({
      id: `kitchen:${location.id}`,
      // "unknown" (grey readings, nothing waiting) is not an alarm. Grey readings with tickets
      // waiting are already "down" in the summary (A8-03), so they reach the owner as critical.
      severity:
        summary.state === 'down' ? 'critical' : summary.state === 'degraded' ? 'warning' : 'ok',
      summary: `${prefix}${summary.message}`,
    });
  }
  return results;
}

export async function databaseChecks(
  db: Db,
  clock: Clock,
  idGen: IdGen,
  options: DatabaseCheckOptions = {},
): Promise<CheckResult[]> {
  return [
    await outboxCheck(db, clock),
    await pinGuessCheck(db, clock),
    ...(await kitchenChecks(db, clock, idGen, options)),
  ];
}
