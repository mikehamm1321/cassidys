import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { StaffingWeekSchema, type StaffingWeek } from '@cassidys/contracts';
import { StaffingHistoryStore } from '@cassidys/database';
import { addDays, CALIFORNIA_LABOR, suggestStaffing, weekOf } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/**
 * M9-T11 staffing suggestions for the Schedule tab: per day and hour of a workweek, how busy
 * the same weekday usually is, how many people that suggests, how many are planned and the
 * difference. Read only, with the right that reads the schedule (TIME_MANAGE). It never
 * adds, changes or publishes a shift; the manager decides. Only counts: no names, no pay.
 */
export const staffingSuggestionRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const DateParams = z.object({ date: z.iso.date() }).strict();

  app.get(
    '/shift-plan/weeks/:date/staffing',
    { config: { auth: { permission: 'TIME_MANAGE' } } },
    async (request): Promise<StaffingWeek> => {
      const { date } = parseWith(DateParams, request.params, 'params');
      if (app.db === undefined)
        throw new ApiError(
          503,
          'STAFFING_UNAVAILABLE',
          'Staffing suggestions need the hub database',
          { retryable: true },
        );
      const store = new StaffingHistoryStore(app.db);
      const weekStart = weekOf(date, CALIFORNIA_LABOR.workweekStartsOn);
      const weekEnd = addDays(weekStart, 6);
      const history = await store.history(app.locationId, app.clock.now());
      const shifts = await store.plannedShifts(app.locationId, weekStart, weekEnd);
      // The shop's hours from the published menu; none published yet reads as no hours set.
      const hours = (await app.menuSource.latest(app.locationId))?.document.hours ?? {};
      const days = Array.from({ length: 7 }, (_, i) => {
        const d = addDays(weekStart, i);
        const past = history.weekdays[new Date(`${d}T12:00:00Z`).getUTCDay()];
        return { date: d, daysLooked: past?.looked.length ?? 0, history: past?.days ?? [] };
      });
      return StaffingWeekSchema.parse({
        weekStart,
        weekEnd,
        timeZone: history.timeZone,
        hoursKnown: Object.keys(hours).length > 0,
        settings: history.settings,
        days: suggestStaffing({
          days,
          hours,
          cutoff: history.cutoff,
          settings: history.settings,
          shifts,
        }),
      });
    },
  );

  done();
};
