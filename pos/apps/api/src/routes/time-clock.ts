import type { FastifyPluginCallback } from 'fastify';
import {
  TimeClockStateSchema,
  TimePunchRequestSchema,
  TimeStatusRequestSchema,
  type TimeClockState,
  type TimePunchAction,
} from '@cassidys/contracts';
import { TimeClockStore, TimePunchError, type TimeEntryRow } from '@cassidys/database';
import { CALIFORNIA_LABOR, laborSummary } from '@cassidys/domain';
import { requireDevice } from '../auth';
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
    return { auth: app.auth, store: new TimeClockStore(app.db) };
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
  done();
};
