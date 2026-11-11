import type { FastifyPluginCallback } from 'fastify';
import {
  RouteSuggestionSettingsInputSchema,
  RouteSuggestionSettingsSchema,
  type StoreSettings,
} from '@cassidys/contracts';
import { StoreSettingsStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Shop settings managers can change from the admin Settings tab. Each section has its own
 * PUT that replaces one key inside `locations.settings` and leaves the others untouched;
 * every change is on the audit log with before and after.
 *
 * Route suggestions (M5-T13) need the same right as managing delivery runs on the dispatch
 * board, which is where they show: a manager right drivers do not have.
 */
export const storeSettingsRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Shop settings need the hub database');
    return new StoreSettingsStore(app.db);
  };

  app.get(
    '/store-settings',
    { config: { auth: { permission: 'DELIVERY_RUN_MANAGE' } } },
    async (): Promise<StoreSettings> => store().read(app.locationId),
  );

  app.put(
    '/store-settings/route-suggestions',
    {
      config: {
        auth: { permission: 'DELIVERY_RUN_MANAGE' },
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = parseWith(RouteSuggestionSettingsInputSchema, request.body, 'body');
      // The same check the dispatch board reads the setting with, so a saved value is one
      // the board can use.
      const value = parseWith(RouteSuggestionSettingsSchema, input, 'body');
      return store().saveRouteSuggestions(
        app.locationId,
        value,
        {
          auditId: app.idGen.next(),
          employeeId: staff.employee.id,
          deviceId: staff.deviceId,
          requestId: request.id,
        },
        app.clock.now(),
      );
    },
  );

  done();
};
