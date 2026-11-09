import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  TimeClockStateSchema,
  TimePunchRequestSchema,
  TimeShiftAddSchema,
  TimeShiftFixSchema,
  TimesheetSchema,
  TimeStatusRequestSchema,
  type TimeClockState,
  type TimePunchAction,
  type TimeShift,
  type Timesheet,
} from '@cassidys/contracts';
import {
  StaffStore,
  TimeClockStore,
  TimePunchError,
  TimeShiftError,
  type ShiftTimes,
  type TimeEntryRow,
} from '@cassidys/database';
import {
  addDays,
  CALIFORNIA_LABOR,
  csvDollars,
  laborSummary,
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
/** A correct PIN here never resets the terminal's wrong-PIN count (see AuthService.identify). */
const NO_RESET = { clearDeviceFailures: false } as const;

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
    const employee = await auth.identify(requireDevice(request), body, NO_RESET);
    return state(employee, await store.openShift(app.locationId, employee.id));
  });

  app.post('/time-clock/punch', { config: { auth: { mode: 'device' } } }, async (request) => {
    const body = parseWith(TimePunchRequestSchema, request.body, 'body');
    const { auth, store } = deps();
    const device = requireDevice(request);
    const employee = await auth.identify(device, body, NO_RESET);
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
      if (error instanceof TimePunchError) throw new ApiError(409, error.code, error.message);
      throw error;
    }
  });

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
        error.code === 'TIME_SHIFT_NOT_FOUND' ? 404 : 409,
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

  done();
};
