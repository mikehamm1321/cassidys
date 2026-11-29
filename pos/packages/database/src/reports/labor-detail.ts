import { sql, type Transaction } from 'kysely';
import {
  LaborHourlyReportSchema,
  LaborOvertimeReportSchema,
  LaborScheduleReportSchema,
  TimeEditPunchSchema,
  TimeEditsReportSchema,
  type LaborHourlyReport,
  type LaborHours,
  type LaborOvertimeReport,
  type LaborScheduleReport,
  type TimeEditPunch,
  type TimeEditsReport,
} from '@cassidys/contracts';
import {
  addDays,
  laborBySlot,
  laborRatios,
  overtimeWeek,
  scheduleRows,
  slotTime,
  weekOf,
  zonedInstant,
  type LaborPolicy,
  type PayRate,
  type PlannedTimes,
  type Shift,
} from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { TimeClockStore, type TimeEntryRow } from '../staff/time-clock';
import { businessDates } from './dates';

type Trx = Transaction<Database>;

/** Q-129: the owner's labor target, 26 %, until `reportTargets.laborTargetBps` says otherwise. */
export const DEFAULT_LABOR_TARGET_BPS = 2600;

/** How the hourly report places overtime, in the words the report carries. */
export const LABOR_HOURLY_RULE =
  "Each person's pay for a workday (regular at the rate in effect that day, overtime at 1.5× and double time at 2×, weekly overtime worked out over the whole workweek) is spread over that day's worked minutes pro rata, so every hour that person worked that day carries the same share of the overtime. The hours add up to the daily labor report to the cent.";

const EXCLUDES =
  'Pay at each rate with overtime (1.5×) and double time (2×). Not included: meal and rest break premiums, tips, payroll taxes and benefits.';

interface EmployeeLite {
  id: string;
  displayName: string;
  active: boolean;
}

const asRules = (s: TimeEntryRow): Shift => ({
  id: s.id,
  clockIn: s.clockInAt,
  clockOut: s.clockOutAt,
  breaks: s.breaks.map((b) => ({ kind: b.kind, start: b.startAt, end: b.endAt })),
});

const byName = (a: EmployeeLite, b: EmployeeLite) =>
  a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id);

/**
 * The stored shift (a TimeEntryRow as JSON, dates as ISO text) as a punch: its times and
 * breaks. The contract's schema checks the result, so a malformed row fails loudly.
 */
function punchOf(stored: unknown): TimeEditPunch | null {
  if (stored === null || stored === undefined) return null;
  const field = (o: unknown, key: string): unknown =>
    typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[key] : undefined;
  const iso = (t: unknown) =>
    typeof t === 'string' || t instanceof Date ? new Date(t).toISOString() : null;
  const breaks = field(stored, 'breaks');
  return TimeEditPunchSchema.parse({
    clockInAt: iso(field(stored, 'clockInAt')),
    clockOutAt: iso(field(stored, 'clockOutAt')),
    breaks: (Array.isArray(breaks) ? (breaks as unknown[]) : []).map((b) => ({
      kind: field(b, 'kind'),
      startAt: iso(field(b, 'startAt')),
      endAt: iso(field(b, 'endAt')),
    })),
  });
}

/**
 * R3 labor depth (docs/specifications/LABOR_REPORTS.md): labor against sales by hour, planned
 * against clocked minutes, the week's overtime projection, and the time-punch edit log. Each
 * report is read in one repeatable-read, read-only snapshot, so its parts agree, and writes
 * nothing. The time clock's own rules (`laborSummary`) do the counting; the policy (time zone,
 * cutoff, overtime thresholds) is the caller's, the same one the daily labor report uses.
 */
export class LaborDetailStore {
  constructor(private readonly db: Db) {}

  private snapshot<T>(read: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(read);
  }

  private static async employees(trx: Trx, locationId: string): Promise<EmployeeLite[]> {
    const rows = await trx
      .selectFrom('employees')
      .select(['id', 'display_name', 'active'])
      .where('location_id', '=', locationId)
      .orderBy('display_name')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({ id: r.id, displayName: r.display_name, active: r.active }));
  }

  /** Shifts that clocked in from `from`'s workday start to `to`'s end. */
  private static shifts(
    trx: Trx,
    locationId: string,
    policy: LaborPolicy,
    from: string,
    to: string,
  ): Promise<TimeEntryRow[]> {
    return new TimeClockStore(trx).shifts(locationId, {
      from: zonedInstant(from, policy.workdayStart, policy.timeZone),
      to: zonedInstant(addDays(to, 1), policy.workdayStart, policy.timeZone),
    });
  }

  /** Published, not deleted, planned shifts starting on dates `from` to `to`. */
  private static async planned(
    trx: Trx,
    locationId: string,
    from: string,
    to: string,
  ): Promise<(PlannedTimes & { employeeId: string })[]> {
    const rows = await trx
      .selectFrom('planned_shifts')
      .select(['employee_id', 'work_date', 'start_time', 'end_time'])
      .where('location_id', '=', locationId)
      .where('state', '=', 'PUBLISHED')
      .where('deleted_at', 'is', null)
      .where('work_date', '>=', from)
      .where('work_date', '<=', to)
      .orderBy('work_date')
      .orderBy('start_time')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      employeeId: r.employee_id,
      date: r.work_date,
      start: r.start_time,
      end: r.end_time,
    }));
  }

  /**
   * Labor and sales by hour or quarter-hour of the shop's day over the dates (owner only at
   * the API). Labor comes from whole workweeks' shifts, as the daily report reads them;
   * sales are the daily report's net sales (sent orders of those business dates, not drafts,
   * not cancelled), placed by when each order was sent, as the sales report's hourly table.
   */
  async hourly(
    locationId: string,
    q: { from: string; to: string; stepMinutes: 15 | 60; policy: LaborPolicy; now: Date },
  ): Promise<LaborHourlyReport> {
    const { policy, stepMinutes } = q;
    return this.snapshot(async (trx) => {
      const location = await trx
        .selectFrom('locations')
        .select(['timezone', 'settings'])
        .where('id', '=', locationId)
        .executeTakeFirstOrThrow();
      const weekFrom = weekOf(q.from, policy.workweekStartsOn);
      const weekTo = addDays(weekOf(q.to, policy.workweekStartsOn), 6);
      const shifts = await LaborDetailStore.shifts(trx, locationId, policy, weekFrom, weekTo);
      const employees = await LaborDetailStore.employees(trx, locationId);
      const rates = await trx
        .selectFrom('employee_pay_rates')
        .select(['employee_id', 'hourly_cents', 'effective_from', 'created_at'])
        .where('location_id', '=', locationId)
        .execute();
      const ratesOf = (id: string): PayRate[] =>
        rates
          .filter((r) => r.employee_id === id)
          .map((r) => ({
            effectiveFrom: r.effective_from,
            hourlyCents: r.hourly_cents,
            createdAt: new Date(r.created_at).toISOString(),
          }));
      const dates = businessDates(q.from, q.to);
      const labor = laborBySlot(
        employees.map((e) => ({
          name: e.displayName,
          shifts: shifts.filter((s) => s.employeeId === e.id).map(asRules),
          rates: ratesOf(e.id),
        })),
        policy,
        q.now,
        dates,
        stepMinutes,
      );

      // Net sales and orders per slot of the time each order was sent (its first
      // OrderSubmitted event, on the shop's wall clock). An order with no such event has no
      // slot: it is counted apart, and still in the totals.
      const step = stepMinutes;
      const sales = new Map(
        (
          await sql<{ slot: number | null; orders: string | number; net: string | number | null }>`
            SELECT CASE WHEN sent.at IS NULL THEN NULL ELSE
                     ((extract(hour FROM sent.at AT TIME ZONE ${policy.timeZone})::int * 60
                       + extract(minute FROM sent.at AT TIME ZONE ${policy.timeZone})::int)
                      / ${step}::int) * ${step}::int END AS slot,
                   count(*) AS orders,
                   sum(o.subtotal_cents - o.discount_cents) AS net
            FROM orders o
            LEFT JOIN LATERAL (
              SELECT min(e.occurred_at) AS at FROM order_events e
              WHERE e.order_id = o.id AND e.type = 'OrderSubmitted'
            ) sent ON true
            WHERE o.location_id = ${locationId}
              AND o.business_date BETWEEN ${q.from}::date AND ${q.to}::date
              AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
            GROUP BY 1`.execute(trx)
        ).rows.map((r) => [r.slot, { orders: Number(r.orders), net: Number(r.net ?? 0) }]),
      );
      const slots = labor.slots.map((s) => {
        const sold = sales.get(s.start);
        const figures = {
          workedMinutes: s.workedMinutes,
          laborCents: s.laborCents,
          unpricedMinutes: s.unpricedMinutes,
          netSalesCents: sold?.net ?? 0,
          orders: sold?.orders ?? 0,
        };
        return {
          start: slotTime(s.start),
          end: slotTime(s.start + stepMinutes),
          ...figures,
          ...laborRatios(figures),
        };
      });
      const untimed = sales.get(null) ?? { orders: 0, net: 0 };
      const sum = (pick: (s: (typeof slots)[number]) => number) =>
        slots.reduce((t, s) => t + pick(s), 0);
      const totals = {
        workedMinutes: sum((s) => s.workedMinutes),
        laborCents: sum((s) => s.laborCents),
        unpricedMinutes: sum((s) => s.unpricedMinutes),
        netSalesCents: sum((s) => s.netSalesCents) + untimed.net,
        orders: sum((s) => s.orders) + untimed.orders,
      };
      return LaborHourlyReportSchema.parse({
        from: q.from,
        to: q.to,
        timeZone: location.timezone,
        generatedAt: q.now.toISOString(),
        stepMinutes,
        laborTargetBps: laborTargetBps(location.settings),
        slots,
        untimed: { orders: untimed.orders, netSalesCents: untimed.net },
        totals: { ...totals, ...laborRatios(totals) },
        missingRates: labor.missingRates,
        openShifts: shifts
          .filter((s) => s.clockOutAt === null)
          .map((s) => ({
            name: employees.find((e) => e.id === s.employeeId)?.displayName ?? 'Someone',
            since: s.clockInAt.toISOString(),
          }))
          .sort((a, b) => a.since.localeCompare(b.since)),
        rule: LABOR_HOURLY_RULE,
        excludes: EXCLUDES,
      });
    });
  }

  /**
   * Planned (published) against clocked minutes by business day and person. Minutes only.
   * Shifts are read from the workday before `from`, so one that crossed the cutoff into it
   * counts there; planned shifts from the date before `from` to the date after `to`, since a
   * shift planned to start at 2 AM belongs to the business day before.
   */
  async schedule(
    locationId: string,
    q: { from: string; to: string; policy: LaborPolicy; now: Date },
  ): Promise<LaborScheduleReport> {
    const { policy } = q;
    return this.snapshot(async (trx) => {
      const shifts = await LaborDetailStore.shifts(
        trx,
        locationId,
        policy,
        addDays(q.from, -1),
        q.to,
      );
      const planned = await LaborDetailStore.planned(
        trx,
        locationId,
        addDays(q.from, -1),
        addDays(q.to, 1),
      );
      const employees = await LaborDetailStore.employees(trx, locationId);
      const dates = businessDates(q.from, q.to);
      const rows = scheduleRows(
        employees
          .filter(
            (e) =>
              shifts.some((s) => s.employeeId === e.id) ||
              planned.some((p) => p.employeeId === e.id),
          )
          .map((e) => ({
            id: e.id,
            displayName: e.displayName,
            shifts: shifts.filter((s) => s.employeeId === e.id).map(asRules),
            planned: planned.filter((p) => p.employeeId === e.id),
          })),
        policy,
        q.now,
        dates,
      );
      const add = (list: typeof rows) => {
        const plannedMinutes = list.reduce((t, r) => t + r.plannedMinutes, 0);
        const workedMinutes = list.reduce((t, r) => t + r.workedMinutes, 0);
        return { plannedMinutes, workedMinutes, differenceMinutes: workedMinutes - plannedMinutes };
      };
      return LaborScheduleReportSchema.parse({
        from: q.from,
        to: q.to,
        timeZone: policy.timeZone,
        generatedAt: q.now.toISOString(),
        rows,
        days: dates.map((date) => ({ date, ...add(rows.filter((r) => r.date === date)) })),
        totals: {
          ...add(rows),
          unplanned: rows.filter((r) => r.status === 'UNPLANNED').length,
          notClockedIn: rows.filter((r) => r.status === 'NOT_CLOCKED_IN').length,
        },
      });
    });
  }

  /**
   * The workweek holding `week`: each person's hours so far and projected with the published
   * plan's shifts still ahead. Hours only. Shifts are read as the daily labor report reads a
   * week (clock-ins from its first workday start to its last's end).
   */
  async overtime(
    locationId: string,
    q: { week: string; policy: LaborPolicy; now: Date },
  ): Promise<LaborOvertimeReport> {
    const { policy } = q;
    const weekStart = weekOf(q.week, policy.workweekStartsOn);
    const weekEnd = addDays(weekStart, 6);
    return this.snapshot(async (trx) => {
      const shifts = await LaborDetailStore.shifts(trx, locationId, policy, weekStart, weekEnd);
      // The Saturday before can run past Sunday's cutoff into the week.
      const planned = await LaborDetailStore.planned(
        trx,
        locationId,
        addDays(weekStart, -1),
        addDays(weekEnd, 1),
      );
      const employees = await LaborDetailStore.employees(trx, locationId);
      const people = employees
        .filter(
          (e) =>
            e.active ||
            shifts.some((s) => s.employeeId === e.id) ||
            planned.some((p) => p.employeeId === e.id),
        )
        .sort(byName)
        .map((e) => ({
          employee: { id: e.id, displayName: e.displayName },
          ...overtimeWeek(
            shifts.filter((s) => s.employeeId === e.id).map(asRules),
            planned.filter((p) => p.employeeId === e.id),
            policy,
            q.now,
            weekStart,
          ),
        }));
      const addHours = (pick: (p: (typeof people)[number]) => LaborHours): LaborHours =>
        people.reduce<LaborHours>(
          (t, p) => {
            const h = pick(p);
            return {
              workedMinutes: t.workedMinutes + h.workedMinutes,
              regularMinutes: t.regularMinutes + h.regularMinutes,
              overtimeMinutes: t.overtimeMinutes + h.overtimeMinutes,
              doubleTimeMinutes: t.doubleTimeMinutes + h.doubleTimeMinutes,
            };
          },
          { workedMinutes: 0, regularMinutes: 0, overtimeMinutes: 0, doubleTimeMinutes: 0 },
        );
      return LaborOvertimeReportSchema.parse({
        weekStart,
        weekEnd,
        timeZone: policy.timeZone,
        asOf: q.now.toISOString(),
        people,
        totals: {
          soFar: addHours((p) => p.soFar),
          plannedRemainingMinutes: people.reduce((t, p) => t + p.plannedRemainingMinutes, 0),
          projected: addHours((p) => p.projected),
        },
      });
    });
  }

  /**
   * Every time-punch edit saved in the business days `from` to `to` (by when it was saved),
   * newest first: whose shift, who made it, the shift before and after, and the reason.
   * A manager's fix is saved at once, so today the person who asked is the one who approved,
   * and a fix that was refused (a stale revision, an overlap) was never stored.
   */
  async timeEdits(
    locationId: string,
    q: { from: string; to: string; policy: LaborPolicy; now: Date },
  ): Promise<TimeEditsReport> {
    const { policy } = q;
    return this.snapshot(async (trx) => {
      const rows = await trx
        .selectFrom('time_entry_edits as ed')
        .innerJoin('time_entries as te', 'te.id', 'ed.entry_id')
        .innerJoin('employees as worker', 'worker.id', 'te.employee_id')
        .innerJoin('employees as editor', 'editor.id', 'ed.edited_by')
        .select([
          'ed.id',
          'ed.created_at',
          'ed.reason',
          'ed.before',
          'ed.after',
          'ed.entry_id',
          'te.employee_id',
          'worker.display_name as worker_name',
          'ed.edited_by',
          'editor.display_name as editor_name',
        ])
        .where('te.location_id', '=', locationId)
        .where('ed.created_at', '>=', zonedInstant(q.from, policy.workdayStart, policy.timeZone))
        .where(
          'ed.created_at',
          '<',
          zonedInstant(addDays(q.to, 1), policy.workdayStart, policy.timeZone),
        )
        .orderBy('ed.created_at', 'desc')
        .orderBy('ed.id', 'desc')
        .execute();
      return TimeEditsReportSchema.parse({
        from: q.from,
        to: q.to,
        timeZone: policy.timeZone,
        generatedAt: q.now.toISOString(),
        edits: rows.map((r) => {
          const before = punchOf(r.before);
          const editor = { id: r.edited_by, displayName: r.editor_name };
          return {
            id: r.id,
            at: new Date(r.created_at).toISOString(),
            status: 'APPROVED',
            kind: before === null ? 'ADDED' : 'CHANGED',
            shiftId: r.entry_id,
            employee: { id: r.employee_id, displayName: r.worker_name },
            requestedBy: editor,
            approvedBy: editor,
            reason: r.reason,
            before,
            after: punchOf(r.after),
          };
        }),
      });
    });
  }
}

/** `settings.reportTargets.laborTargetBps` when it is a whole 0–10000, else 26 % (Q-129). */
export function laborTargetBps(settings: unknown): number {
  const targets =
    typeof settings === 'object' && settings !== null
      ? (settings as Record<string, unknown>)['reportTargets']
      : undefined;
  const value =
    typeof targets === 'object' && targets !== null
      ? (targets as Record<string, unknown>)['laborTargetBps']
      : undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000
    ? value
    : DEFAULT_LABOR_TARGET_BPS;
}
