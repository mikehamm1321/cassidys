import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  AvailabilitySavedSchema,
  AvailabilitySetSchema,
  MyPlannedShiftsSchema,
  PlannedShiftChangeSchema,
  PlannedShiftCreateSchema,
  PlannedShiftDeleteQuerySchema,
  PlannedShiftSchema,
  ShiftPlanPublishSchema,
  ShiftPlanWeekSchema,
  type MyPlannedShifts,
  type PlannedShift,
  type ShiftPlanWeek,
} from '@cassidys/contracts';
import {
  ShiftPlanError,
  ShiftPlanStore,
  type PlannedShiftRow,
  type WeekPlan,
} from '@cassidys/database';
import { businessDate, CALIFORNIA_LABOR, passesMidnight } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M9-T09a advance shift planning. Managers (TIME_MANAGE, the permission that guards time
 * clock fixes) draft a week's shifts, see the warnings, publish the week and change it
 * later; every change is logged with who, when, before and after. Any signed-in person
 * reads their own published shifts. Planned time is never worked time: these routes read
 * and write only the planning tables, never the time clock, payroll or labor report.
 */
export const shiftPlanRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const store = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'SHIFT_PLAN_UNAVAILABLE', 'Shift planning needs the hub database', {
        retryable: true,
      });
    return new ShiftPlanStore(app.db, CALIFORNIA_LABOR.workweekStartsOn);
  };
  const manage = { auth: { permission: 'TIME_MANAGE' } } as const;
  const newId = () => app.idGen.next();

  const asShift = (s: PlannedShiftRow): PlannedShift =>
    PlannedShiftSchema.parse({ ...s, overnight: passesMidnight(s.start, s.end) });
  const asWeek = (w: WeekPlan): ShiftPlanWeek =>
    ShiftPlanWeekSchema.parse({
      weekStart: w.weekStart,
      weekEnd: w.weekEnd,
      timeZone: app.location.timeZone,
      published:
        w.published === null
          ? null
          : { at: w.published.at.toISOString(), byName: w.published.byName },
      draftCount: w.shifts.filter((s) => s.state === 'DRAFT').length,
      employees: w.employees,
      shifts: w.shifts.map(asShift),
      unavailable: w.unavailable,
      conflicts: w.conflicts,
    });
  const planErrors = (error: unknown): never => {
    if (error instanceof ShiftPlanError) {
      if (error.code === 'SHIFT_PLAN_NOT_FOUND' || error.code === 'SHIFT_PLAN_EMPLOYEE_NOT_FOUND')
        throw new ApiError(404, error.code, error.message);
      if (error.code === 'SHIFT_PLAN_OTHER_WEEK')
        throw ApiError.badRequest(error.code, error.message);
      throw new ApiError(409, error.code, error.message, {
        ...(error.conflicts.length === 0 ? {} : { details: { conflicts: error.conflicts } }),
      });
    }
    throw error;
  };
  const input = (body: {
    employeeId: string;
    date: string;
    start: string;
    end: string;
    role?: string | null | undefined;
    note?: string | null | undefined;
  }) => ({
    employeeId: body.employeeId,
    date: body.date,
    start: body.start,
    end: body.end,
    role: body.role ?? null,
    note: body.note ?? null,
  });

  const DateParams = z.object({ date: z.iso.date() }).strict();
  const IdParams = z.object({ id: z.uuid() }).strict();
  const EmployeeParams = z.object({ employeeId: z.uuid() }).strict();

  /** The workweek holding a date, with its warnings. */
  app.get('/shift-plan/weeks/:date', { config: manage }, async (request) => {
    const { date } = parseWith(DateParams, request.params, 'params');
    return asWeek(await store().week(app.locationId, date));
  });

  // Pressing Save twice must make one shift: the key replays the first answer.
  app.post(
    '/shift-plan/shifts',
    { config: { ...manage, idempotency: {} } },
    async (request, reply) => {
      const body = parseWith(PlannedShiftCreateSchema, request.body, 'body');
      const saved = await store()
        .createShift({
          locationId: app.locationId,
          shift: input(body),
          editedBy: requireStaff(request).employee.id,
          now: app.clock.now(),
          newId,
        })
        .catch(planErrors);
      return reply.status(201).send(asShift(saved));
    },
  );

  // A second press sends the old revision and is refused (409 SHIFT_PLAN_CHANGED).
  app.put('/shift-plan/shifts/:id', { config: manage }, async (request) => {
    const { id } = parseWith(IdParams, request.params, 'params');
    const body = parseWith(PlannedShiftChangeSchema, request.body, 'body');
    const saved = await store()
      .changeShift({
        locationId: app.locationId,
        shiftId: id,
        expectedRevision: body.expectedRevision,
        shift: input(body),
        editedBy: requireStaff(request).employee.id,
        now: app.clock.now(),
        newId,
      })
      .catch(planErrors);
    return asShift(saved);
  });

  app.delete('/shift-plan/shifts/:id', { config: manage }, async (request, reply) => {
    const { id } = parseWith(IdParams, request.params, 'params');
    const { expectedRevision } = parseWith(PlannedShiftDeleteQuerySchema, request.query, 'query');
    await store()
      .deleteShift({
        locationId: app.locationId,
        shiftId: id,
        expectedRevision,
        editedBy: requireStaff(request).employee.id,
        now: app.clock.now(),
        newId,
      })
      .catch(planErrors);
    return reply.status(204).send();
  });

  /** Replaces one person's times they cannot work (entered by a manager). */
  app.put('/shift-plan/availability/:employeeId', { config: manage }, async (request) => {
    const { employeeId } = parseWith(EmployeeParams, request.params, 'params');
    const body = parseWith(AvailabilitySetSchema, request.body, 'body');
    const saved = await store()
      .setUnavailable({
        locationId: app.locationId,
        employeeId,
        entries: body.unavailable,
        editedBy: requireStaff(request).employee.id,
        now: app.clock.now(),
        newId,
      })
      .catch(planErrors);
    return AvailabilitySavedSchema.parse({ unavailable: saved });
  });

  /**
   * Publishes the week holding a date. With warnings: 409 SHIFT_PLAN_CONFLICTS (the warnings
   * in details) unless `acknowledgeConflicts` is true. That refusal changed nothing, so the
   * same key may be sent again with the acknowledgement.
   */
  app.post(
    '/shift-plan/weeks/:date/publish',
    {
      config: { ...manage, idempotency: { retryableCodes: ['SHIFT_PLAN_CONFLICTS'] } },
    },
    async (request) => {
      const { date } = parseWith(DateParams, request.params, 'params');
      const body = parseWith(ShiftPlanPublishSchema, request.body ?? {}, 'body');
      const week = await store()
        .publishWeek({
          locationId: app.locationId,
          date,
          acknowledgeConflicts: body.acknowledgeConflicts === true,
          editedBy: requireStaff(request).employee.id,
          now: app.clock.now(),
          newId,
        })
        .catch(planErrors);
      return asWeek(week);
    },
  );

  /**
   * The signed-in person's own published shifts from today (the business day, so a closing
   * shift still shows after midnight) on. Never anyone else's, never drafts.
   */
  app.get(
    '/shift-plan/mine',
    { config: { auth: {} } },
    async (request): Promise<MyPlannedShifts> => {
      const me = requireStaff(request).employee.id;
      const from = businessDate(
        app.clock.now(),
        app.location.timeZone,
        app.location.businessDayCutoff.slice(0, 5),
      );
      const shifts = await store().mine(app.locationId, me, from);
      return MyPlannedShiftsSchema.parse({
        from,
        shifts: shifts.map((s) => ({
          id: s.id,
          date: s.date,
          start: s.start,
          end: s.end,
          overnight: passesMidnight(s.start, s.end),
          role: s.role,
          note: s.note,
        })),
      });
    },
  );

  done();
};
