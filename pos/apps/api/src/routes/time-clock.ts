import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  TimeClockStateSchema,
  TimePunchRequestSchema,
  TimeShiftAddSchema,
  TimeShiftFixSchema,
  LaborReportSchema,
  PayRateAddSchema,
  PayRatesSchema,
  TimesheetSchema,
  TimeStatusRequestSchema,
  type LaborReport,
  type PayRates,
  type TimeClockState,
  type TimePunchAction,
  type TimeShift,
  type Timesheet,
} from '@cassidys/contracts';
import {
  netSalesByDay,
  PayRateError,
  PayRateStore,
  StaffStore,
  TimeClockStore,
  TimePunchError,
  TimeShiftError,
  type ShiftTimes,
  type TimeEntryRow,
} from '@cassidys/database';
import {
  addDays,
  businessDate,
  CALIFORNIA_LABOR,
  csvDollars,
  divideRounded,
  laborByDay,
  laborSummary,
  rateOn,
  weekOf,
  toCsv,
  zonedInstant,
  type CsvCell,
  type Shift,
} from '@cassidys/domain';
import { requireDevice, requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M9-T08b time clock on a paired terminal: an employee's PIN (with sign-in's lockouts)
 * shows where they stand and makes a punch, without starting a POS session. Punches name
 * what they do (never a toggle), so a retried request can only be refused with a clear
 * message, never punch twice.
 */

export const timeClockRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const deps = () => {
    if (app.auth === undefined || app.db === undefined)
      throw new ApiError(503, 'TIME_CLOCK_UNAVAILABLE', 'The time clock needs the hub database', {
        retryable: true,
      });
    return { auth: app.auth, db: app.db, store: new TimeClockStore(app.db) };
  };

  const state = (
    employee: { id: string; displayName: string },
    shift: TimeEntryRow | undefined,
    punched?: { action: TimePunchAction; at: Date },
  ): TimeClockState => {
    const now = app.clock.now();
    const open = shift?.breaks.find((b) => b.endAt === null);
    const worked =
      shift === undefined
        ? 0
        : laborSummary(
            [
              {
                id: shift.id,
                clockIn: shift.clockInAt,
                clockOut: shift.clockOutAt,
                breaks: shift.breaks.map((b) => ({ kind: b.kind, start: b.startAt, end: b.endAt })),
              },
            ],
            { ...CALIFORNIA_LABOR, timeZone: app.location.timeZone },
            now,
          ).totals.workedMinutes;
    return TimeClockStateSchema.parse({
      employee: { id: employee.id, displayName: employee.displayName },
      status:
        shift?.clockOutAt !== null
          ? 'OFF'
          : open === undefined
            ? 'WORKING'
            : open.kind === 'MEAL'
              ? 'ON_MEAL'
              : 'ON_REST',
      shift:
        shift === undefined
          ? null
          : {
              id: shift.id,
              clockInAt: shift.clockInAt.toISOString(),
              clockOutAt: shift.clockOutAt?.toISOString() ?? null,
              breaks: shift.breaks.map((b) => ({
                kind: b.kind,
                startAt: b.startAt.toISOString(),
                endAt: b.endAt?.toISOString() ?? null,
              })),
              workedMinutes: worked,
            },
      ...(punched === undefined
        ? {}
        : { punched: { action: punched.action, at: punched.at.toISOString() } }),
    });
  };

  app.post('/time-clock/status', { config: { auth: { mode: 'device' } } }, async (request) => {
    const body = parseWith(TimeStatusRequestSchema, request.body, 'body');
    const { auth, store } = deps();
    const employee = await auth.identify(requireDevice(request), body, 'TIME_CLOCK');
    return state(employee, await store.openShift(app.locationId, employee.id));
  });

  /** Names the recorded shift in shop time, so a manager knows which one to fix. */
  const overlapMessage = (shift: { clockInAt: Date; clockOutAt: Date }): string => {
    const zone = app.location.timeZone;
    const day = (d: Date) =>
      d.toLocaleDateString('en-US', {
        timeZone: zone,
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
    const time = (d: Date) =>
      d.toLocaleTimeString('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' });
    const from = `${day(shift.clockInAt)}, ${time(shift.clockInAt)}`;
    const to =
      day(shift.clockOutAt) === day(shift.clockInAt)
        ? time(shift.clockOutAt)
        : `${day(shift.clockOutAt)}, ${time(shift.clockOutAt)}`;
    return `You already have a shift from ${from} to ${to}. Ask a manager to fix that shift, then clock in.`;
  };

  // A lost reply must not turn the terminal's retry into "already clocked in": the punch takes
  // an Idempotency-Key. The key is bound to the device and the body without the PIN (a plain
  // hash of a short PIN must never be stored); the device is checked before a replay.
  const punchIdempotency = {
    scope: (request: FastifyRequest) =>
      `POST /v1/time-clock/punch device:${requireDevice(request).id}`,
    fingerprintBody: (body: unknown) => {
      if (typeof body !== 'object' || body === null) return body;
      const { pin: _pin, ...rest } = body as Record<string, unknown>;
      return rest;
    },
  };
  app.post(
    '/time-clock/punch',
    { config: { auth: { mode: 'device' }, idempotency: punchIdempotency } },
    async (request) => {
      const body = parseWith(TimePunchRequestSchema, request.body, 'body');
      const { auth, store } = deps();
      const device = requireDevice(request);
      const employee = await auth.identify(device, body, 'TIME_CLOCK');
      const now = app.clock.now();
      try {
        const shift = await store.punch({
          locationId: app.locationId,
          employeeId: employee.id,
          deviceId: device.id,
          action: body.action,
          now,
          newId: () => app.idGen.next(),
        });
        return state(employee, shift, { action: body.action, at: now });
      } catch (error) {
        if (error instanceof TimePunchError)
          throw new ApiError(
            409,
            error.code,
            error.overlap === undefined ? error.message : overlapMessage(error.overlap),
          );
        throw error;
      }
    },
  );

  // ---- M9-T08c: the manager's timesheet, fixes and payroll (TIME_MANAGE) ----------------

  const manage = { config: { auth: { permission: 'TIME_MANAGE' } } } as const;
  const RangeSchema = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
  const MAX_DAYS = 62;
  const policy = () => ({
    ...CALIFORNIA_LABOR,
    timeZone: app.location.timeZone,
    workdayStart: app.location.businessDayCutoff.slice(0, 5),
  });
  const rangeOf = (query: unknown) => {
    const r = parseWith(RangeSchema, query, 'query');
    const days = (Date.parse(r.to) - Date.parse(r.from)) / 86_400_000 + 1;
    if (days < 1 || days > MAX_DAYS)
      throw ApiError.badRequest(
        'TIME_RANGE_INVALID',
        `Choose a start on or before the end, at most ${String(MAX_DAYS)} days`,
      );
    const p = policy();
    return {
      ...r,
      instants: {
        from: zonedInstant(r.from, p.workdayStart, p.timeZone),
        to: zonedInstant(addDays(r.to, 1), p.workdayStart, p.timeZone),
      },
    };
  };
  const asRules = (s: TimeEntryRow): Shift => ({
    id: s.id,
    clockIn: s.clockInAt,
    clockOut: s.clockOutAt,
    breaks: s.breaks.map((b) => ({ kind: b.kind, start: b.startAt, end: b.endAt })),
  });
  const asShift = (s: TimeEntryRow, edited: boolean): TimeShift => ({
    id: s.id,
    employeeId: s.employeeId,
    clockInAt: s.clockInAt.toISOString(),
    clockOutAt: s.clockOutAt?.toISOString() ?? null,
    revision: s.revision,
    breaks: s.breaks.map((b) => ({
      kind: b.kind,
      startAt: b.startAt.toISOString(),
      endAt: b.endAt?.toISOString() ?? null,
    })),
    edited,
  });

  const timesheet = async (query: unknown): Promise<Timesheet> => {
    const { store, db } = deps();
    const range = rangeOf(query);
    const employees = await new StaffStore(db).listEmployees(app.locationId);
    const shifts = await store.shifts(app.locationId, range.instants);
    const edited = await store.editedIds(shifts.map((s) => s.id));
    const now = app.clock.now();
    return TimesheetSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: app.location.timeZone,
      employees: employees
        .map((e) => {
          const own = shifts.filter((s) => s.employeeId === e.id);
          const summary = laborSummary(own.map(asRules), policy(), now, {
            from: range.from,
            to: range.to,
          });
          return {
            employee: { id: e.id, displayName: e.displayName, active: e.active },
            shifts: own.map((s) => asShift(s, edited.has(s.id))),
            ...summary,
          };
        })
        // Everyone who worked, plus everyone active (so a missing punch is visible).
        .filter((e) => e.shifts.length > 0 || e.employee.active)
        .sort((a, b) => a.employee.displayName.localeCompare(b.employee.displayName)),
    });
  };

  app.get('/time-clock/timesheet', manage, (request) => timesheet(request.query));

  /** The proposed times must make sense (breaks inside the shift, ends after starts). */
  const proposed = (body: {
    clockInAt: string;
    clockOutAt: string | null;
    breaks: { kind: 'MEAL' | 'REST'; startAt: string; endAt: string | null }[];
  }): ShiftTimes => {
    const next: ShiftTimes = {
      clockInAt: new Date(body.clockInAt),
      clockOutAt: body.clockOutAt === null ? null : new Date(body.clockOutAt),
      breaks: body.breaks.map((b) => ({
        kind: b.kind,
        startAt: new Date(b.startAt),
        endAt: b.endAt === null ? null : new Date(b.endAt),
      })),
    };
    if (next.clockOutAt !== null && next.clockOutAt < next.clockInAt)
      throw ApiError.badRequest('TIME_SHIFT_INVALID', 'Clock-out is before clock-in');
    const end = next.clockOutAt ?? app.clock.now();
    for (const b of next.breaks)
      if (
        b.startAt < next.clockInAt ||
        b.startAt > end ||
        (b.endAt !== null && (b.endAt < b.startAt || b.endAt > end))
      )
        throw ApiError.badRequest(
          'TIME_SHIFT_INVALID',
          'Each break must start and end inside the shift, and end after it starts',
        );
    return next;
  };
  const shiftErrors = (error: unknown): never => {
    if (error instanceof TimeShiftError)
      throw new ApiError(
        error.code === 'TIME_SHIFT_NOT_FOUND'
          ? 404
          : error.code === 'TIME_SHIFT_IN_FUTURE'
            ? 400
            : 409,
        error.code,
        error.message,
      );
    throw error;
  };

  const ShiftParams = z.object({ id: z.uuid() });
  app.put('/time-clock/shifts/:id', manage, async (request) => {
    const { id } = parseWith(ShiftParams, request.params, 'params');
    const body = parseWith(TimeShiftFixSchema, request.body, 'body');
    const { store } = deps();
    const fixed = await store
      .fixShift({
        locationId: app.locationId,
        shiftId: id,
        expectedRevision: body.expectedRevision,
        next: proposed(body),
        editedBy: requireStaff(request).employee.id,
        reason: body.reason,
        now: app.clock.now(),
        newId: () => app.idGen.next(),
      })
      .catch(shiftErrors);
    return asShift(fixed, true);
  });

  app.post('/time-clock/shifts', manage, async (request, reply) => {
    const body = parseWith(TimeShiftAddSchema, request.body, 'body');
    const { store } = deps();
    const added = await store
      .addShift({
        locationId: app.locationId,
        employeeId: body.employeeId,
        next: proposed(body),
        editedBy: requireStaff(request).employee.id,
        reason: body.reason,
        now: app.clock.now(),
        newId: () => app.idGen.next(),
      })
      .catch(shiftErrors);
    return reply.status(201).send(asShift(added, true));
  });

  /** Payroll: one row per person and workday, then their totals; hours in decimals. */
  app.get('/time-clock/payroll.csv', manage, async (request, reply) => {
    const sheet = await timesheet(request.query);
    const hours = (minutes: number) => csvDollars(Math.round((minutes * 100) / 60));
    const codes = (flags: readonly { code: string }[]) =>
      [...new Set(flags.map((f) => f.code))].join('; ');
    const rows: CsvCell[][] = [
      ['Employee', 'Workday', 'Worked hours', 'Regular', 'Overtime', 'Double time', 'Flags'],
    ];
    for (const e of sheet.employees) {
      if (e.days.length === 0) continue;
      for (const d of e.days)
        rows.push([
          e.employee.displayName,
          d.workday,
          hours(d.workedMinutes),
          hours(d.regularMinutes),
          hours(d.overtimeMinutes),
          hours(d.doubleTimeMinutes),
          codes(e.flags.filter((f) => f.workday === d.workday)),
        ]);
      rows.push([
        e.employee.displayName,
        'Total',
        hours(e.totals.workedMinutes),
        hours(e.totals.regularMinutes),
        hours(e.totals.overtimeMinutes),
        hours(e.totals.doubleTimeMinutes),
        codes(e.flags.filter((f) => f.workday === undefined)),
      ]);
    }
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header(
        'content-disposition',
        `attachment; filename="payroll-${sheet.from}-to-${sheet.to}.csv"`,
      )
      .send(toCsv(rows));
  });

  // ---- M9-T09: pay rates (PAY_RATES_MANAGE, the owner) and the labor % report --------

  const payRateAccess = { config: { auth: { permission: 'PAY_RATES_MANAGE' } } } as const;

  app.get('/staff/pay-rates', payRateAccess, async (): Promise<PayRates> => {
    const { db } = deps();
    const employees = await new StaffStore(db).listEmployees(app.locationId);
    const history = await new PayRateStore(db, app.idGen).history(app.locationId);
    const p = policy();
    const today = businessDate(app.clock.now(), p.timeZone, p.workdayStart);
    return PayRatesSchema.parse({
      today,
      employees: employees
        .map((e) => {
          const own = history.filter((r) => r.employeeId === e.id);
          return {
            employee: { id: e.id, displayName: e.displayName, active: e.active },
            currentCents: rateOn(own, today) ?? null,
            history: own,
          };
        })
        .filter((e) => e.employee.active || e.history.length > 0)
        .sort((a, b) => a.employee.displayName.localeCompare(b.employee.displayName)),
    });
  });

  const employeeParams = z.object({ id: z.uuid() }).strict();
  app.post('/staff/:id/pay-rates', payRateAccess, async (request, reply) => {
    const { db } = deps();
    const { id } = parseWith(employeeParams, request.params, 'params');
    const body = parseWith(PayRateAddSchema, request.body, 'body');
    const saved = await new PayRateStore(db, app.idGen)
      .add(app.locationId, id, body, requireStaff(request).employee.id, app.clock.now())
      .catch((error: unknown) => {
        if (error instanceof PayRateError) throw ApiError.notFound('Employee');
        throw error;
      });
    return reply.status(201).send(saved);
  });

  /**
   * Labor % (PAY_RATES_MANAGE, the owner, by default): each business day's time-clock hours
   * at each person's rate in effect that day, overtime and double time worked out over whole
   * workweeks, against that day's net sales. Owner-only because daily labor dollars plus the
   * per-person hours on the timesheet would let a manager work out anyone's rate (Q-45).
   */
  app.get('/reports/labor', payRateAccess, async (request): Promise<LaborReport> => {
    const { store, db } = deps();
    const range = rangeOf(request.query);
    const p = policy();
    const weekFrom = weekOf(range.from, p.workweekStartsOn);
    const weekTo = addDays(weekOf(range.to, p.workweekStartsOn), 6);
    const shifts = await store.shifts(app.locationId, {
      from: zonedInstant(weekFrom, p.workdayStart, p.timeZone),
      to: zonedInstant(addDays(weekTo, 1), p.workdayStart, p.timeZone),
    });
    const employees = await new StaffStore(db).listEmployees(app.locationId);
    const rates = await new PayRateStore(db, app.idGen).history(app.locationId);
    const now = app.clock.now();
    const people = employees.map((e) => ({
      name: e.displayName,
      days: laborSummary(shifts.filter((s) => s.employeeId === e.id).map(asRules), p, now).days,
      rates: rates.filter((r) => r.employeeId === e.id),
    }));
    const dates: string[] = [];
    for (let d = range.from; d <= range.to; d = addDays(d, 1)) dates.push(d);
    const sales = await netSalesByDay(db, app.locationId, range);
    const days = laborByDay(people, dates).map((l) => {
      const net = sales.get(l.workday) ?? 0;
      return {
        date: l.workday,
        workedMinutes: l.workedMinutes,
        laborCents: l.payCents,
        netSalesCents: net,
        laborBps: share(l.payCents, net),
        unpricedMinutes: l.unpricedMinutes,
        missingRates: l.missingRates,
      };
    });
    const sum = (pick: (d: (typeof days)[number]) => number) =>
      days.reduce((s, d) => s + pick(d), 0);
    const laborCents = sum((d) => d.laborCents);
    const netSalesCents = sum((d) => d.netSalesCents);
    return LaborReportSchema.parse({
      from: range.from,
      to: range.to,
      days,
      totals: {
        workedMinutes: sum((d) => d.workedMinutes),
        laborCents,
        netSalesCents,
        laborBps: share(laborCents, netSalesCents),
        unpricedMinutes: sum((d) => d.unpricedMinutes),
        missingRates: [...new Set(days.flatMap((d) => d.missingRates))].sort((a, b) =>
          a.localeCompare(b),
        ),
      },
      // Costed up to now: a forgotten clock-out would quietly grow, so name them.
      openShifts: shifts
        .filter((s) => s.clockOutAt === null)
        .map((s) => ({
          name: employees.find((e) => e.id === s.employeeId)?.displayName ?? 'Someone',
          since: s.clockInAt.toISOString(),
        }))
        .sort((a, b) => a.since.localeCompare(b.since)),
      excludes:
        'Pay at each rate with overtime (1.5×) and double time (2×). Not included: meal and rest break premiums, tips, payroll taxes and benefits.',
    });
  });

  done();
};

/** a as a share of b in basis points, rounded half up; null when b is not positive. */
function share(a: number, b: number): number | null {
  if (b <= 0) return null;
  return Number(divideRounded(BigInt(a) * 10_000n, BigInt(b), 'HALF_UP'));
}
