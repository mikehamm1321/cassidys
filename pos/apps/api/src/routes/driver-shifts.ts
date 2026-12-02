import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { DriverRosterSchema, DriverShiftCommandSchema } from '@cassidys/contracts';
import { DriverShiftStore, DriverShiftError, driversReadiness } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { replanQuietly } from './dispatch-plan';

export const driverShiftRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Driver shifts need the hub database');
    return new DriverShiftStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof DriverShiftError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `DRIVER_SHIFT_${error.kind}`,
          error.message,
        );
      if ((error as { code?: string }).code === '23505')
        throw ApiError.conflict(
          'DRIVER_SHIFT_CONFLICT',
          'Driver shift changed; reload before trying again',
        );
      // Do not expose raw SQL diagnostics or staff/bank information in logs/errors.
      throw ApiError.unavailable('Driver shifts are temporarily unavailable');
    }
  };
  app.get('/drivers/roster', { config: { auth: { permission: 'DELIVERY_DISPATCH' } } }, () =>
    safe(async () => {
      const roster = await store().roster(app.locationId);
      const db = app.db;
      if (!db) throw ApiError.unavailable('Driver shifts need the hub database');
      // Q-82: whether each driver is clocked in, so the list and the dispatch board say why
      // someone cannot leave. Display only: DEPART checks again. D-6 (note 6): no bank is
      // needed before a run, so the roster no longer says whether one was issued.
      const shifts = roster.drivers.flatMap((d) =>
        d.shift ? [{ id: d.shift.id, employeeId: d.employeeId }] : [],
      );
      const ready = await driversReadiness(
        db,
        app.locationId,
        shifts,
        roster.drivers.map((d) => d.employeeId),
      );
      return DriverRosterSchema.parse({
        ...roster,
        drivers: roster.drivers.map((d) => ({
          ...d,
          clockedIn: ready.clockedIn.has(d.employeeId),
        })),
      });
    }),
  );
  app.get(
    '/driver-shifts/:id',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const staff = requireStaff(request);
      return safe(async () => {
        const shift = await store().get(app.locationId, id);
        if (!shift) throw new ApiError(404, 'DRIVER_SHIFT_NOT_FOUND', 'Driver shift not found');
        if (
          shift.employeeId !== staff.employee.id &&
          !staff.permissions.includes('DRIVER_SHIFT_MANAGE')
        )
          throw new ApiError(403, 'PERMISSION_DENIED', 'A manager must view another driver’s bank');
        return shift;
      });
    },
  );
  app.post(
    '/driver-shifts/commands',
    {
      config: {
        auth: { permission: 'DELIVERY_DISPATCH' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `drivers:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${staff.permissions.includes('DRIVER_SHIFT_MANAGE')}`;
          },
        },
      },
    },
    async (request) => {
      const parsed = parseWith(DriverShiftCommandSchema, request.body, 'body');
      // D-6 (note 6): every driver's bank is the hub's one setting, whatever a screen sends.
      const command =
        parsed.type === 'OPEN' ? { ...parsed, bankCents: app.config.DRIVER_BANK_CENTS } : parsed;
      const staff = requireStaff(request);
      const result = await safe(() =>
        store().execute(app.locationId, command, {
          actor: { deviceId: staff.deviceId, employeeId: staff.employee.id },
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
          canManage: staff.permissions.includes('DRIVER_SHIFT_MANAGE'),
        }),
      );
      // A driver in or out of line changes who gets the next run. Never fails the command.
      await replanQuietly(app);
      return result;
    },
  );
  done();
};
