import type { FastifyPluginCallback } from 'fastify';
import {
  RouteSuggestionSettingsInputSchema,
  RouteSuggestionSettingsSchema,
  StaffingSettingsInputSchema,
  StaffingSettingsSchema,
  type Permission,
  type StoreSettings,
} from '@cassidys/contracts';
import { StoreSettingsStore, type StoreSettingsActor } from '@cassidys/database';
import { requireStaff, type StaffPrincipal } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Shop settings managers can change from the admin Settings tab. Each section has its own
 * PUT that replaces one key inside `locations.settings` and leaves the others untouched;
 * every change is on the audit log with before and after.
 *
 * Each section needs the right of the screen it changes:
 * - route suggestions (M5-T13): the right that manages delivery runs on the dispatch board,
 *   where they show; a manager right drivers do not have.
 * - staffing suggestions (M9-T11): the right that plans the Schedule tab, where they show.
 */
const SECTION_RIGHTS = {
  routeSuggestions: 'DELIVERY_RUN_MANAGE',
  staffing: 'TIME_MANAGE',
} as const satisfies Record<keyof StoreSettings, Permission>;

/** Only the sections this person has the right to; the others are left out, not refused. */
function visibleTo(staff: StaffPrincipal, all: Required<StoreSettings>): StoreSettings {
  const can = (section: keyof StoreSettings) => staff.permissions.includes(SECTION_RIGHTS[section]);
  return {
    ...(can('routeSuggestions') ? { routeSuggestions: all.routeSuggestions } : {}),
    ...(can('staffing') ? { staffing: all.staffing } : {}),
  };
}

export const storeSettingsRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Shop settings need the hub database');
    return new StoreSettingsStore(app.db);
  };
  const actor = (staff: StaffPrincipal, requestId: string): StoreSettingsActor => ({
    auditId: app.idGen.next(),
    employeeId: staff.employee.id,
    deviceId: staff.deviceId,
    requestId,
  });

  // Any signed-in person may ask; the answer holds only the sections they have the right
  // to, and someone with none of the rights is refused as a permission route would be.
  app.get('/store-settings', { config: { auth: {} } }, async (request): Promise<StoreSettings> => {
    const staff = requireStaff(request);
    const rights = Object.values(SECTION_RIGHTS);
    if (!rights.some((p) => staff.permissions.includes(p)))
      throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        details: { permission: rights.join(' or ') },
      });
    return visibleTo(staff, await store().read(app.locationId));
  });

  app.put(
    '/store-settings/route-suggestions',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.routeSuggestions },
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
      return visibleTo(
        staff,
        await store().saveRouteSuggestions(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
        ),
      );
    },
  );

  app.put(
    '/store-settings/staffing',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.staffing },
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = parseWith(StaffingSettingsInputSchema, request.body, 'body');
      // The same check the Schedule tab reads the setting with.
      const value = parseWith(StaffingSettingsSchema, input, 'body');
      return visibleTo(
        staff,
        await store().saveStaffing(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
        ),
      );
    },
  );

  done();
};
